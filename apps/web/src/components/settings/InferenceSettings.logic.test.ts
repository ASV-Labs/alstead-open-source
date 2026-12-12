import { describe, expect, it } from "vite-plus/test";
import {
  inferenceServerBaseUrlProblem,
  InferenceServerId,
  type InferenceServerConfig,
  type InferenceServerSnapshot,
} from "@t3tools/contracts";
import * as Result from "effect/Result";

import {
  describeInferenceModelContext,
  describeInferenceServerFallback,
  describeInferenceServerLoad,
  describeInferenceServerCheckedAt,
  describeProviderInstanceLocality,
  draftFromInferenceServer,
  EMPTY_INFERENCE_SERVER_DRAFT,
  inferenceServerDraftDropsSavedKey,
  inferenceServerFromDraft,
  inferenceServerIdFromName,
  inferenceServerOffers,
  inferenceServerOriginHost,
  inferenceServerPlace,
  inferenceServerRemovalPatch,
  inferenceServerSnapshotSource,
  latestInferenceServerSnapshots,
  normalizeInferenceServerBaseUrl,
  providerInstanceInferenceMark,
  resolveInferenceServerLink,
} from "./InferenceSettings.logic";
import { formatDayAwareTimestamp, formatShortTimestamp } from "../../timestampFormat";

const REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";
const rtx = InferenceServerId.make("rtx");
const savedRtx: InferenceServerConfig = {
  displayName: "RTX box",
  baseUrl: "http://10.0.0.5:8000/v1",
  apiKey: REDACTED,
  enabled: false,
  maxConcurrency: 4,
};

describe("normalizeInferenceServerBaseUrl", () => {
  it("adds /v1 to a bare host and drops trailing slashes", () => {
    expect(normalizeInferenceServerBaseUrl(" http://localhost:11434 ")).toEqual(
      Result.succeed("http://localhost:11434/v1"),
    );
    expect(normalizeInferenceServerBaseUrl("https://gpu.lan/api/v1///")).toEqual(
      Result.succeed("https://gpu.lan/api/v1"),
    );
  });

  it("refuses URLs that would put a secret in plain settings", () => {
    expect(Result.isFailure(normalizeInferenceServerBaseUrl("http://me:pw@gpu.lan/v1"))).toBe(true);
    expect(Result.isFailure(normalizeInferenceServerBaseUrl("http://gpu.lan/v1?key=x"))).toBe(true);
    expect(Result.isFailure(normalizeInferenceServerBaseUrl("http://gpu.lan/v1#x"))).toBe(true);
  });

  it("refuses empty, partial and non-http addresses with the server's own messages", () => {
    expect(normalizeInferenceServerBaseUrl("")).toEqual(Result.fail("Enter the server's address."));
    expect(Result.isFailure(normalizeInferenceServerBaseUrl("localhost:11434"))).toBe(true);
    for (const raw of ["ftp://gpu.lan", "http://me:pw@gpu.lan/v1", "http://gpu.lan/v1?key=x"]) {
      expect(normalizeInferenceServerBaseUrl(raw)).toEqual(
        Result.fail(inferenceServerBaseUrlProblem(raw)),
      );
    }
  });
});

describe("inferenceServerIdFromName", () => {
  it("slugs names and keeps ids starting with a letter", () => {
    expect(inferenceServerIdFromName("RTX 4090 Box")).toBe("rtx-4090-box");
    expect(inferenceServerIdFromName("10.0.0.5")).toBe("server-10-0-0-5");
    expect(inferenceServerIdFromName("!!!")).toBeNull();
  });
});

describe("inferenceServerFromDraft", () => {
  it("adds an enabled server named after its host when no name is given", () => {
    const result = inferenceServerFromDraft(
      { ...EMPTY_INFERENCE_SERVER_DRAFT, baseUrl: "http://localhost:11434" },
      new Set(),
      { mode: "add" },
    );
    expect(result).toEqual(
      Result.succeed({
        id: "localhost",
        config: { baseUrl: "http://localhost:11434/v1", apiKey: "", enabled: true },
      }),
    );
  });

  it("reports every blocking field at once", () => {
    const result = inferenceServerFromDraft(
      { ...EMPTY_INFERENCE_SERVER_DRAFT, name: "RTX", baseUrl: "nope", maxConcurrency: "0" },
      new Set(["rtx"]),
      { mode: "add" },
    );
    expect(Result.isFailure(result) && Object.keys(result.failure).toSorted()).toEqual([
      "baseUrl",
      "maxConcurrency",
      "name",
    ]);
  });

  it("refuses a name already registered on add", () => {
    const result = inferenceServerFromDraft(
      { ...EMPTY_INFERENCE_SERVER_DRAFT, name: "rtx", baseUrl: "http://gpu.lan" },
      new Set(["rtx"]),
      { mode: "add" },
    );
    expect(result).toEqual(Result.fail({ name: "A server with this name exists." }));
  });

  it("echoes the redacted key back so an edit keeps the stored key", () => {
    const draft = { ...draftFromInferenceServer(savedRtx), maxConcurrency: "" };
    expect(draft.apiKey).toBe("");
    const result = inferenceServerFromDraft(draft, new Set(["rtx"]), {
      mode: "edit",
      id: rtx,
      config: savedRtx,
    });
    expect(result).toEqual(
      Result.succeed({
        id: rtx,
        config: {
          displayName: "RTX box",
          baseUrl: "http://10.0.0.5:8000/v1",
          apiKey: REDACTED,
          enabled: false,
        },
      }),
    );
  });

  it("replaces or clears the key only when asked", () => {
    const target = { mode: "edit", id: rtx, config: savedRtx } as const;
    const replaced = inferenceServerFromDraft(
      { ...draftFromInferenceServer(savedRtx), apiKey: " sk-new " },
      new Set(["rtx"]),
      target,
    );
    const cleared = inferenceServerFromDraft(
      { ...draftFromInferenceServer(savedRtx), apiKey: "ignored", clearApiKey: true },
      new Set(["rtx"]),
      target,
    );
    expect(Result.isSuccess(replaced) && replaced.success.config.apiKey).toBe("sk-new");
    expect(Result.isSuccess(cleared) && cleared.success.config.apiKey).toBe("");
  });

  it("drops the saved key when the address moves to another host, unless one is retyped", () => {
    const target = { mode: "edit", id: rtx, config: savedRtx } as const;
    const saved = draftFromInferenceServer(savedRtx);
    const keyOf = (draft: typeof saved) => {
      const result = inferenceServerFromDraft(draft, new Set(["rtx"]), target);
      return Result.isSuccess(result) ? result.success.config.apiKey : null;
    };
    const repathed = { ...saved, baseUrl: "http://10.0.0.5:8000/api/v1" };
    const moved = { ...saved, baseUrl: "https://elsewhere.example" };
    expect(inferenceServerDraftDropsSavedKey(repathed, savedRtx.baseUrl)).toBe(false);
    expect(keyOf(repathed)).toBe(REDACTED);
    expect(inferenceServerDraftDropsSavedKey(moved, savedRtx.baseUrl)).toBe(true);
    expect(keyOf(moved)).toBe("");
    expect(keyOf({ ...moved, apiKey: "sk-new" })).toBe("sk-new");
    expect(inferenceServerDraftDropsSavedKey(moved, undefined)).toBe(false);
  });
});

describe("fallback servers", () => {
  const mac = InferenceServerId.make("mac");
  const rtxConfig: InferenceServerConfig = { ...savedRtx, fallbackServerId: mac };
  const macConfig: InferenceServerConfig = {
    baseUrl: "http://mac.lan:1234/v1",
    apiKey: "",
    enabled: true,
  };
  const servers = { [rtx]: rtxConfig, [mac]: macConfig };

  it("accepts only another registered server", () => {
    const target = { mode: "edit", id: rtx, config: rtxConfig } as const;
    const ids = new Set(Object.keys(servers));
    const draft = draftFromInferenceServer(rtxConfig);
    expect(draft.fallbackServerId).toBe("mac");
    const kept = inferenceServerFromDraft(draft, ids, target);
    expect(Result.isSuccess(kept) && kept.success.config.fallbackServerId).toBe("mac");
    for (const fallbackServerId of ["rtx", "gone"]) {
      expect(inferenceServerFromDraft({ ...draft, fallbackServerId }, ids, target)).toEqual(
        Result.fail({ fallbackServerId: "Choose another registered server, or none." }),
      );
    }
    const cleared = inferenceServerFromDraft({ ...draft, fallbackServerId: "" }, ids, target);
    expect(Result.isSuccess(cleared) && "fallbackServerId" in cleared.success.config).toBe(false);
  });

  it("notes the fallback and whether it is still usable", () => {
    expect(describeInferenceServerFallback(rtxConfig, servers)).toBe("fallback mac");
    expect(describeInferenceServerFallback(macConfig, servers)).toBeNull();
    expect(
      describeInferenceServerFallback(
        { fallbackServerId: InferenceServerId.make("gone") },
        servers,
      ),
    ).toBe("fallback gone (not registered)");
  });

  it("clears a removed server as the fallback of the others in the same patch", () => {
    const { fallbackServerId: _fallback, ...rtxWithoutFallback } = rtxConfig;
    expect(inferenceServerRemovalPatch(servers, mac)).toEqual({
      [mac]: null,
      [rtx]: rtxWithoutFallback,
    });
    expect(inferenceServerRemovalPatch(servers, rtx)).toEqual({ [rtx]: null });
  });
});

describe("runaway reply watchdog", () => {
  const target = (config: InferenceServerConfig) => ({ mode: "edit", id: rtx, config }) as const;
  const save = (config: InferenceServerConfig, watchdog: boolean) => {
    const result = inferenceServerFromDraft(
      { ...draftFromInferenceServer(config), watchdog },
      new Set(["rtx"]),
      target(config),
    );
    return Result.isSuccess(result) ? result.success.config : undefined;
  };

  it("is on by default and saved only when turned off", () => {
    expect(EMPTY_INFERENCE_SERVER_DRAFT.watchdog).toBe(true);
    expect(draftFromInferenceServer(savedRtx).watchdog).toBe(true);
    expect(save(savedRtx, true)).not.toHaveProperty("watchdog");
    const off = save(savedRtx, false);
    expect(off?.watchdog).toEqual({ enabled: false });
    expect(draftFromInferenceServer(off!).watchdog).toBe(false);
    expect(save(off!, true)).not.toHaveProperty("watchdog");
  });

  it("keeps watchdog and server fields this form does not edit", () => {
    // A newer server's additions, which this client's schema does not know.
    const newer = {
      ...savedRtx,
      watchdog: { enabled: false, idleSeconds: 60 },
      priority: "high",
    } as InferenceServerConfig;
    expect(save(newer, true)).toMatchObject({ watchdog: { idleSeconds: 60 }, priority: "high" });
    expect(save(newer, true)?.watchdog).not.toHaveProperty("enabled");
    expect(save(newer, false)?.watchdog).toEqual({ enabled: false, idleSeconds: 60 });
  });
});

describe("resolveInferenceServerLink", () => {
  const { displayName: _displayName, ...unnamed } = savedRtx;
  const servers = {
    [rtx]: savedRtx,
    [InferenceServerId.make("mac")]: { ...unnamed, enabled: true },
  };

  it("names the linked server and whether it is on", () => {
    expect(resolveInferenceServerLink(undefined, servers)).toEqual({ kind: "none" });
    expect(resolveInferenceServerLink("mac", servers)).toEqual({ kind: "enabled", name: "mac" });
    expect(resolveInferenceServerLink("rtx", servers)).toEqual({
      kind: "disabled",
      name: "RTX box",
    });
  });

  it("keeps the id of a server that was removed", () => {
    expect(resolveInferenceServerLink("gone", servers)).toEqual({ kind: "missing", id: "gone" });
  });
});

describe("describeProviderInstanceLocality", () => {
  const gateway = InferenceServerId.make("gateway");
  const servers = {
    [rtx]: { ...savedRtx, enabled: true },
    [gateway]: { baseUrl: "https://llm.example.com/v1", apiKey: "", enabled: true },
  };
  const toggle = (
    instance: Parameters<typeof describeProviderInstanceLocality>[0],
    local: boolean,
  ) => providerInstanceInferenceMark(describeProviderInstanceLocality(instance, servers), local);

  it("counts a link as local only for an enabled server on a private network", () => {
    expect(describeProviderInstanceLocality({ inferenceServerId: rtx }, servers).local).toBe(true);
    expect(describeProviderInstanceLocality({ inferenceServerId: gateway }, servers).local).toBe(
      false,
    );
    expect(
      describeProviderInstanceLocality(
        { inferenceServerId: rtx },
        { [rtx]: { ...savedRtx, enabled: false } },
      ).local,
    ).toBe(false);
  });

  it("lets a cloud mark overrule a private link, and says so", () => {
    const locality = describeProviderInstanceLocality(
      { inference: "cloud", inferenceServerId: rtx },
      servers,
    );
    expect(locality.local).toBe(false);
    expect(locality.note).toContain("Turned off here");
  });

  it("explains why a link to a public address is not local", () => {
    expect(
      describeProviderInstanceLocality({ inferenceServerId: gateway }, servers).note,
    ).toContain("not on a private network");
    expect(describeProviderInstanceLocality({}, servers)).toEqual({
      local: false,
      linkMakesLocal: false,
      note: null,
    });
  });

  it("writes a mark only when the switch disagrees with the link", () => {
    expect(toggle({}, true)).toBe("local");
    expect(toggle({ inference: "local" }, false)).toBeUndefined();
    expect(toggle({ inferenceServerId: rtx }, false)).toBe("cloud");
    expect(toggle({ inference: "cloud", inferenceServerId: rtx }, true)).toBeUndefined();
    expect(toggle({ inferenceServerId: gateway }, true)).toBe("local");
    expect(toggle({ inference: "local", inferenceServerId: gateway }, false)).toBeUndefined();
  });
});

describe("server descriptions", () => {
  it("describes the served context window and a different trained one", () => {
    expect(describeInferenceModelContext({ id: "m", servedContextWindow: 131_072 })).toBe(
      "131k context",
    );
    expect(
      describeInferenceModelContext({
        id: "m",
        servedContextWindow: 32_768,
        trainedContextWindow: 1_048_576,
      }),
    ).toBe("33k context (trained 1M)");
    expect(describeInferenceModelContext({ id: "m" })).toBeNull();
  });

  it("describes load and the reported request limit", () => {
    expect(
      describeInferenceServerLoad({ load: { running: 2, waiting: 1 }, maxConcurrentRequests: 8 }),
    ).toBe("2 running · 1 waiting · up to 8 at once");
    expect(describeInferenceServerLoad({})).toBeNull();
  });
});

describe("describeInferenceServerCheckedAt", () => {
  const checkedAt = "2026-11-08T10:00:00.000Z";
  const checkedMs = Date.parse(checkedAt);

  it("labels a manual check by its age and wakes at the next label change", () => {
    expect(
      describeInferenceServerCheckedAt(checkedAt, "refreshed", "24-hour", checkedMs + 3 * 60_000),
    ).toEqual({ label: "Checked 3m ago", msUntilChange: 60_000 });
    expect(
      describeInferenceServerCheckedAt("not-a-date", "refreshed", "24-hour", checkedMs),
    ).toBeNull();
  });

  describe("a pushed snapshot", () => {
    // Local-time instants, so the day boundaries hold in any test timezone.
    const changedAt = new Date(2026, 10, 8, 14, 5).toISOString();
    const time = formatShortTimestamp(changedAt, "24-hour");

    it("says when something last changed, by clock time, until the day ends", () => {
      const later = new Date(2026, 10, 8, 23, 30).getTime();
      expect(describeInferenceServerCheckedAt(changedAt, "pushed", "24-hour", later)).toEqual({
        label: `No change since ${time}`,
        msUntilChange: new Date(2026, 10, 9).getTime() - later,
      });
    });

    it("keeps the same label for hours, unlike a relative age", () => {
      const at = (hour: number) => new Date(2026, 10, 8, hour, 6).getTime();
      expect(describeInferenceServerCheckedAt(changedAt, "pushed", "24-hour", at(15))?.label).toBe(
        describeInferenceServerCheckedAt(changedAt, "pushed", "24-hour", at(22))?.label,
      );
    });

    it("adds the day once it is no longer from today", () => {
      const nextDay = new Date(2026, 10, 9, 9, 0).getTime();
      expect(describeInferenceServerCheckedAt(changedAt, "pushed", "24-hour", nextDay)?.label).toBe(
        `No change since yesterday at ${time}`,
      );
      const weekLater = new Date(2026, 10, 15, 9, 0).getTime();
      expect(
        describeInferenceServerCheckedAt(changedAt, "pushed", "24-hour", weekLater)?.label,
      ).toBe(`No change since ${formatDayAwareTimestamp(changedAt, "24-hour", weekLater)}`);
      expect(
        describeInferenceServerCheckedAt(changedAt, "pushed", "24-hour", weekLater)?.label,
      ).not.toContain("yesterday");
    });

    it("is null for an unreadable time", () => {
      expect(
        describeInferenceServerCheckedAt("not-a-date", "pushed", "24-hour", checkedMs),
      ).toBeNull();
    });
  });
});

describe("latestInferenceServerSnapshots", () => {
  const snapshot = (
    checkedAt: string | null,
    overrides: Partial<InferenceServerSnapshot> = {},
  ): InferenceServerSnapshot => ({
    id: rtx,
    displayName: "RTX box",
    baseUrl: "http://10.0.0.5:8000/v1",
    enabled: true,
    status: "ready",
    checkedAt,
    models: [],
    ...overrides,
  });
  const early = "2026-11-08T10:00:00.000Z";
  const late = "2026-11-08T11:00:00.000Z";

  it("shows a refresh's newer check over the pushed one, which only moves on a change", () => {
    const pushed = [snapshot(early)];
    const refreshed = [snapshot(late, { load: { running: 1, waiting: 0 } })];
    expect(latestInferenceServerSnapshots(pushed, refreshed)).toEqual(refreshed);
    expect(latestInferenceServerSnapshots([snapshot(null)], [snapshot(early)])).toEqual([
      snapshot(early),
    ]);
  });

  it("keeps the pushed list when the refresh is older or describes another setup", () => {
    const pushed = [snapshot(late)];
    expect(latestInferenceServerSnapshots(pushed, [snapshot(early)])).toBe(pushed);
    expect(latestInferenceServerSnapshots(pushed, [])).toBe(pushed);
    const edited = [snapshot(early, { baseUrl: "http://10.0.0.6:8000/v1" })];
    expect(
      latestInferenceServerSnapshots(edited, [
        snapshot(late, { baseUrl: "http://10.0.0.5:8000/v1" }),
      ]),
    ).toBe(edited);
    // A server removed since the refresh stays removed.
    expect(latestInferenceServerSnapshots([], [snapshot(late)])).toEqual([]);
  });

  it("tells a kept pushed snapshot from a newer manual check", () => {
    const other = InferenceServerId.make("mac");
    const pushed = [snapshot(late), snapshot(early, { id: other })];
    const refreshed = [snapshot(early), snapshot(late, { id: other })];
    const [kept, checked] = latestInferenceServerSnapshots(pushed, refreshed);
    expect(inferenceServerSnapshotSource(kept!, pushed)).toBe("pushed");
    expect(inferenceServerSnapshotSource(checked!, pushed)).toBe("refreshed");
  });
});

describe("servers from another computer", () => {
  const spark = InferenceServerId.make("spark");
  const local = InferenceServerId.make("ollama");
  const origin: Record<InferenceServerId, InferenceServerConfig> = {
    [local]: { baseUrl: "http://localhost:11434/v1", apiKey: "", enabled: true },
    [spark]: {
      displayName: "Spark",
      baseUrl: "http://10.0.0.9:8000/v1",
      apiKey: REDACTED,
      enabled: true,
    },
  };

  it("names the origin by its label or a direct endpoint that isn't loopback", () => {
    expect(inferenceServerOriginHost("studio.lan")).toBe("studio.lan");
    expect(
      inferenceServerOriginHost("Developer's Mac", [
        { httpBaseUrl: "http://127.0.0.1:3773/" },
        { httpBaseUrl: "http://192.168.1.20:3773/" },
      ]),
    ).toBe("192.168.1.20");
    expect(inferenceServerOriginHost("Developer's Mac")).toBeNull();
  });

  it("offers missing servers at the address this computer would use, never the key", () => {
    expect(inferenceServerOffers({}, { servers: origin, host: "studio.lan" })).toEqual([
      { id: local, name: "ollama", baseUrl: "http://studio.lan:11434/v1", needsKey: false },
      { id: spark, name: "Spark", baseUrl: "http://10.0.0.9:8000/v1", needsKey: true },
    ]);
  });

  it("skips servers this computer already has, and loopback ones it can't reach", () => {
    const current: Record<InferenceServerId, InferenceServerConfig> = {
      [InferenceServerId.make("other")]: {
        baseUrl: "http://10.0.0.9:8000/v1",
        apiKey: "",
        enabled: true,
      },
    };
    expect(inferenceServerOffers(current, { servers: origin, host: "studio.lan" })).toEqual([
      { id: local, name: "ollama", baseUrl: "http://studio.lan:11434/v1", needsKey: false },
    ]);
    expect(inferenceServerOffers({}, { servers: origin, host: null })).toEqual([
      { id: spark, name: "Spark", baseUrl: "http://10.0.0.9:8000/v1", needsKey: true },
    ]);
  });
});

describe("inferenceServerPlace", () => {
  it("names the host a server runs on, or this computer for loopback", () => {
    expect(inferenceServerPlace("http://rtx.lan:8000/v1", "studio")).toBe("rtx.lan");
    expect(inferenceServerPlace("http://127.0.0.1:11434/v1", "studio")).toBe("studio");
    expect(inferenceServerPlace("http://[::1]:11434/v1", "studio")).toBe("studio");
    expect(inferenceServerPlace("not a url", "studio")).toBeNull();
  });
});
