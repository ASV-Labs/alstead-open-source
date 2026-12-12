import {
  EnvironmentId,
  InferenceServerId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type ServerProvider,
  type UsageSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { collectLocalUsageModels } from "@t3tools/shared/usageMerge";
import {
  cursorKeychainAccessEnvironments,
  localUsageModelCost,
  needsCursorKeychainAccess,
  refreshUsage,
  refreshUsageLimits,
} from "./usage.ts";

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"]) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, unknown>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: ({ environmentId }: { environmentId: EnvironmentId }) =>
        get(environmentId).query,
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) => get(environmentId).rates.promise,
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, refresh: () => refreshUsage(options) };
}

describe("manual usage refresh", () => {
  it.each(["success", "failure"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("settles when an environment disconnects during the rescan", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await entry.scanStarted.promise;
    registry.set(entry.presentation, null);
    await refreshing;
  });

  it("waits for healthy environments without waiting for a recovering environment", async () => {
    const { registry, environments, refresh } = harness(["healthy", "recovering"]);
    const [healthy, recovering] = environments;
    registry.set(recovering!.presentation, null);
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    for (const entry of environments) entry.rates.resolve(AsyncResult.success(pricing));
    await healthy!.scanStarted.promise;
    expect(finished).toBe(false);
    healthy!.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("settles when connected state has no usable RPC session", async () => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    const refreshing = refresh();
    entry.rates.resolve(
      AsyncResult.fail(
        new EnvironmentRpcUnavailableError({
          environmentId: entry.environmentId,
          message: "No session",
        }),
      ),
    );
    await refreshing;
  });

  it("replaces a scan that started before pricing was refreshed", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let reads = 0;
    const rescanned = Promise.withResolvers<void>();
    const query = Atom.make(
      Effect.promise(() => {
        reads += 1;
        if (reads > 1) {
          rescanned.resolve();
          return Promise.resolve(summary);
        }
        return new Promise<UsageSummary>(() => {});
      }),
    );
    entry.query = query;
    const unmount = registry.mount(query);
    expect(reads).toBe(1);
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await rescanned.promise;
    await refreshing;
    expect(reads).toBe(2);
    unmount();
  });
});

describe("limits refresh cooldown", () => {
  it("runs a fresh check after an in-flight check when settings change", async () => {
    const id = EnvironmentId.make("limits-after-enable");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const afterEnable = refreshUsageLimits(id, newCheck, false, true);
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await afterEnable).toBe("new limits");
    expect(newCheck).toHaveBeenCalledTimes(1);
  });

  it("joins manual calls and gates automatic refreshes after success or failure", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      for (const fails of [false, true]) {
        const id = EnvironmentId.make(`limits-${fails}`);
        const pending = Promise.withResolvers<string>();
        const refresh = vi.fn(() => pending.promise);
        const first = refreshUsageLimits(id, refresh, true);
        await refreshUsageLimits(id, refresh, true);
        const manual = refreshUsageLimits(id, refresh);
        const settled = vi.fn();
        void manual.then(settled, settled);
        expect(settled).not.toHaveBeenCalled();
        expect(refresh).toHaveBeenCalledTimes(1);
        if (fails) {
          const firstFailure = expect(first).rejects.toThrow("unavailable");
          const manualFailure = expect(manual).rejects.toThrow("unavailable");
          pending.reject(new Error("unavailable"));
          await Promise.all([firstFailure, manualFailure]);
        } else {
          pending.resolve("quota");
          expect(await first).toBe("quota");
          expect(await manual).toBe("quota");
        }
        expect(settled).toHaveBeenCalledTimes(1);
        const next = vi.fn(async () => undefined);
        clock.mockReturnValue(300_999);
        await refreshUsageLimits(id, next, true);
        expect(next).not.toHaveBeenCalled();
        clock.mockReturnValue(301_000);
        await refreshUsageLimits(id, next, true);
        expect(next).toHaveBeenCalledTimes(1);
        await refreshUsageLimits(id, next);
        expect(next).toHaveBeenCalledTimes(2);
        clock.mockReturnValue(1_000);
      }
    } finally {
      clock.mockRestore();
    }
  });
});

describe("needsCursorKeychainAccess", () => {
  const cursorPrompt: UsageSummary = {
    ...summary,
    sources: [
      {
        fingerprint: {
          hostId: "host",
          provider: "cursor",
          resolvedHomePath: "/Users/me/.cursor/auth.json",
          volumeId: "volume",
        },
        status: "ok",
        scannedFiles: 0,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 0,
        message: "Cursor account usage is off on this environment.",
        action: "enableCursorKeychain",
      },
    ],
  };
  const cursor = (status: ServerProvider["status"]): ServerProvider => ({
    instanceId: ProviderInstanceId.make("cursor"),
    driver: ProviderDriverKind.make("cursor"),
    enabled: status !== "disabled",
    installed: status === "ready",
    version: null,
    status,
    auth: { status: "unknown" },
    checkedAt: "2026-09-05T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  });

  it("offers access only when Cursor is ready on that environment", () => {
    expect(needsCursorKeychainAccess(cursorPrompt, [cursor("ready")])).toBe(true);
    expect(needsCursorKeychainAccess(cursorPrompt, [cursor("error")])).toBe(false);
    expect(needsCursorKeychainAccess(cursorPrompt, [cursor("disabled")])).toBe(false);
    expect(needsCursorKeychainAccess(cursorPrompt, [])).toBe(false);
    expect(needsCursorKeychainAccess(cursorPrompt, null)).toBe(false);
    expect(needsCursorKeychainAccess(summary, [cursor("ready")])).toBe(false);
  });

  it("stops offering access once any environment reads the Cursor account", () => {
    const off = { summary: cursorPrompt, needsCursorKeychainAccess: true };
    const account: UsageSummary = {
      ...summary,
      sources: [
        {
          fingerprint: {
            hostId: "cursor.com",
            provider: "cursor",
            resolvedHomePath: "cursor-account:abc",
            volumeId: "abc",
          },
          status: "ok",
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 1,
          message: null,
        },
      ],
    };
    expect(cursorKeychainAccessEnvironments([off, off])).toEqual([off, off]);
    expect(
      cursorKeychainAccessEnvironments([
        off,
        { summary: account, needsCursorKeychainAccess: false },
      ]),
    ).toEqual([]);
  });
});

describe("localUsageModelCost", () => {
  const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
  const pi = ProviderDriverKind.make("pi");
  const localModels = collectLocalUsageModels([
    { driver: pi, inference: "local", models: [model("ollama/GLM-4.6"), model("default")] },
    { driver: ProviderDriverKind.make("codex"), inference: "cloud", models: [model("gpt-5")] },
    { driver: ProviderDriverKind.make("claudeAgent"), models: [model("claude-opus-4")] },
  ]);
  const cost = (
    provider: "pi" | "codex" | "claude",
    name: string,
    estimatedCostUsd = 0,
    costUsd = 0,
  ) => localUsageModelCost({ provider, model: name, costUsd, estimatedCostUsd }, localModels);

  it("marks models from instances marked local, for that provider and exact model only", () => {
    expect(cost("pi", "ollama/glm-4.6")).toBe("local");
    expect(cost("pi", "ollama/glm-4.6", 1.5)).toBe("estimate");
    expect(cost("pi", "glm-4.6")).toBeNull();
    expect(cost("codex", "ollama/glm-4.6")).toBeNull();
    expect(cost("pi", "default")).toBeNull();
    expect(cost("codex", "gpt-5")).toBeNull();
    expect(cost("codex", "gpt-5", 1.5, 3)).toBeNull();
    expect(cost("claude", "claude-opus-4")).toBeNull();
  });
});

describe("localUsageModelCost for runs on a registered model server", () => {
  const pi = ProviderDriverKind.make("pi");
  const opencode = ProviderDriverKind.make("opencode");
  const server = (id: string, baseUrl: string, enabled = true) => ({
    id: InferenceServerId.make(id),
    baseUrl,
    enabled,
  });
  const rtx = server("rtx", "http://192.168.1.20:11434/v1");
  type Provider = Parameters<typeof collectLocalUsageModels>[0][number];
  const label = (
    providers: ReadonlyArray<Provider>,
    servers: Parameters<typeof collectLocalUsageModels>[2],
    provider: "pi" | "opencode" | "codex",
    model = "t3-rtx/GLM-4.6",
  ) =>
    localUsageModelCost(
      { provider, model, costUsd: 0, estimatedCostUsd: 0 },
      collectLocalUsageModels(providers, new Set(), servers),
    );

  it("shows Local while the server is down: linked, but listing none of its models", () => {
    const down: Provider = {
      driver: pi,
      inference: "local",
      inferenceServerId: rtx.id,
      models: [],
    };
    expect(label([down], [rtx], "pi")).toBe("local");
  });

  it("shows Local once unlinked, while the server is registered, on and private", () => {
    expect(label([], [rtx], "pi")).toBe("local");
    expect(label([], [rtx], "opencode")).toBe("local");
    expect(label([], [server("rtx", "http://gpu.tailnet.ts.net:8000/v1")], "pi")).toBe("local");
    // Another server's runs, and a provider that records only bare models, are not covered.
    expect(label([], [rtx], "pi", "t3-spark/GLM-4.6")).toBeNull();
    expect(label([], [rtx], "codex")).toBeNull();
  });

  it("shows no Local label once the server is removed or turned off", () => {
    const stillLinked: Provider = {
      driver: opencode,
      inference: "local",
      inferenceServerId: rtx.id,
      models: [],
    };
    expect(label([stillLinked], [], "opencode")).toBeNull();
    expect(label([], [server("rtx", rtx.baseUrl, false)], "pi")).toBeNull();
  });

  it("follows the link rule for a public address and for an instance's own mark", () => {
    const publicServer = server("rtx", "https://api.example.com/v1");
    expect(label([], [publicServer], "pi")).toBeNull();
    const markedLocal: Provider = {
      driver: pi,
      inference: "local",
      inferenceServerId: publicServer.id,
      models: [],
    };
    expect(label([markedLocal], [publicServer], "pi")).toBe("local");
    // A cloud mark wins over a private address, for that provider's runs only.
    const markedCloud: Provider = {
      driver: pi,
      inference: "cloud",
      inferenceServerId: rtx.id,
      models: [],
    };
    expect(label([markedCloud], [rtx], "pi")).toBeNull();
    expect(label([markedCloud], [rtx], "opencode")).toBe("local");
  });

  it("changes nothing for someone with no model server", () => {
    const providers: ReadonlyArray<Provider> = [
      {
        driver: pi,
        inference: "local",
        models: [{ slug: "ollama/GLM-4.6", name: "GLM", isCustom: false, capabilities: null }],
      },
      { driver: ProviderDriverKind.make("codex"), models: [] },
    ];
    expect(collectLocalUsageModels(providers, new Set(), [])).toEqual(
      collectLocalUsageModels(providers),
    );
    expect(label(providers, [], "pi")).toBeNull();
    expect(label(providers, undefined, "pi", "ollama/glm-4.6")).toBe("local");
  });
});
