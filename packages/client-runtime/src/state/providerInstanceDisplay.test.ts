import {
  InferenceServerId,
  ProviderDriverKind,
  ProviderInstanceId,
  type InferenceServerSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeServedModels,
  inferenceModelNotServed,
  normalizeProviderAccentColor,
  providerInstanceInferenceLabel,
  providerInstanceInitials,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "./providerInstanceDisplay.ts";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const acpRegistry = ProviderDriverKind.make("acpRegistry");

describe("resolveProviderInstanceDisplayName", () => {
  it("keeps a snapshot name that differs from the brand label", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("codex"),
        driver: codex,
        displayName: "Work",
      }),
    ).toBe("Work");
  });

  it("humanizes a custom instance id when the snapshot only carries the brand label", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("codex_personal"),
        driver: codex,
        displayName: "Codex",
      }),
    ).toBe("Codex Personal");
  });

  it("uses the brand label for the default instance", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("codex"),
        driver: codex,
      }),
    ).toBe("Codex");
  });
});

describe("providerInstanceInitials", () => {
  it("takes the first two characters of a single word", () => {
    expect(providerInstanceInitials("Codex")).toBe("CO");
  });

  it("takes the first character of each of the first two words", () => {
    expect(providerInstanceInitials("Codex Personal")).toBe("CP");
  });

  it("ignores words past the first two", () => {
    expect(providerInstanceInitials("Codex Personal Backup Account")).toBe("CP");
  });

  it("returns an empty string for an empty label", () => {
    expect(providerInstanceInitials("")).toBe("");
  });

  it("keeps an emoji whole instead of splitting its surrogate pair", () => {
    expect(providerInstanceInitials("😀 Work")).toBe("😀W");
    expect(providerInstanceInitials("😀")).toBe("😀");
  });
});

describe("normalizeProviderAccentColor", () => {
  it("accepts a lowercase hex color", () => {
    expect(normalizeProviderAccentColor("#ff8800")).toBe("#ff8800");
  });

  it("accepts an uppercase hex color", () => {
    expect(normalizeProviderAccentColor("#FF8800")).toBe("#FF8800");
  });

  it("rejects a non-hex value", () => {
    expect(normalizeProviderAccentColor("blue")).toBeUndefined();
  });

  it("rejects a short hex value", () => {
    expect(normalizeProviderAccentColor("#fff")).toBeUndefined();
  });

  it("treats undefined and blank as unset", () => {
    expect(normalizeProviderAccentColor(undefined)).toBeUndefined();
    expect(normalizeProviderAccentColor("   ")).toBeUndefined();
  });
});

describe("shouldShowInstanceBadge", () => {
  it("hides badges for distinct ACP agents sharing the registry driver", () => {
    const mistral = { driverKind: acpRegistry, acpRegistryAgentId: "mistral-vibe" };
    const devin = { driverKind: acpRegistry, acpRegistryAgentId: "devin" };
    expect(shouldShowInstanceBadge(mistral, [mistral, devin])).toBe(false);
    expect(shouldShowInstanceBadge(devin, [mistral, devin])).toBe(false);
  });

  it("shows badges for multiple instances of the same ACP agent", () => {
    const first = { driverKind: acpRegistry, acpRegistryAgentId: "mistral-vibe" };
    const second = { ...first };
    expect(shouldShowInstanceBadge(first, [first, second])).toBe(true);
  });

  it("keeps an explicit accent on a single ACP agent", () => {
    const entry = {
      driverKind: acpRegistry,
      acpRegistryAgentId: "mistral-vibe",
      accentColor: "#ff8800",
    };
    expect(shouldShowInstanceBadge(entry, [entry])).toBe(true);
  });

  it("distinguishes registry instances whose agent identity is unavailable", () => {
    const entry = { driverKind: acpRegistry };
    expect(shouldShowInstanceBadge(entry, [entry, { ...entry }])).toBe(true);
  });

  it("shows the badge when the entry has an accent color", () => {
    const entry = { driverKind: codex, accentColor: "#ff8800" };
    expect(shouldShowInstanceBadge(entry, [entry])).toBe(true);
  });

  it("shows the badge when two entries share a driver, even without an accent", () => {
    const first = { driverKind: codex, accentColor: undefined };
    const second = { driverKind: codex, accentColor: undefined };
    expect(shouldShowInstanceBadge(first, [first, second])).toBe(true);
  });

  it("hides the badge for a single instance of a driver with no accent", () => {
    const entry = { driverKind: codex, accentColor: undefined };
    const other = { driverKind: claude, accentColor: undefined };
    expect(shouldShowInstanceBadge(entry, [entry, other])).toBe(false);
  });
});

describe("providerInstanceInferenceLabel", () => {
  const rtx = InferenceServerId.make("rtx");
  const server = (overrides: Partial<InferenceServerSnapshot> = {}): InferenceServerSnapshot => ({
    id: rtx,
    displayName: "rtx",
    baseUrl: "http://10.0.0.5:8000/v1",
    enabled: true,
    status: "ready",
    checkedAt: null,
    models: [],
    ...overrides,
  });
  const linked = { inference: "local" as const, inferenceServerId: rtx };

  it("says local, then names the linked server and its status", () => {
    expect(providerInstanceInferenceLabel("Pi", linked, [server()])).toBe(
      "Pi · Local · rtx · Ready",
    );
    expect(providerInstanceInferenceLabel("Pi", linked, [server({ status: "unreachable" })])).toBe(
      "Pi · Local · rtx · Unreachable",
    );
    expect(providerInstanceInferenceLabel("Pi", {}, [server()])).toBe("Pi");
  });

  it("names a linked server without calling a cloud instance local", () => {
    expect(
      providerInstanceInferenceLabel("Pi", { inference: "cloud", inferenceServerId: rtx }, [
        server(),
      ]),
    ).toBe("Pi · rtx · Ready");
  });

  it("says Off for a turned-off server and falls back to the local mark", () => {
    expect(
      providerInstanceInferenceLabel("Pi", { inferenceServerId: rtx }, [
        server({ enabled: false }),
      ]),
    ).toBe("Pi · rtx · Off");
    expect(providerInstanceInferenceLabel("Pi", linked, null)).toBe("Pi · Local");
    expect(providerInstanceInferenceLabel("Pi", { inferenceServerId: rtx }, [])).toBe("Pi");
  });
});

describe("inferenceModelNotServed", () => {
  const rtx = InferenceServerId.make("rtx");
  const snapshot = (
    models: ReadonlyArray<string>,
    status: InferenceServerSnapshot["status"] = "ready",
  ): ReadonlyArray<InferenceServerSnapshot> => [
    {
      id: rtx,
      displayName: "RTX box",
      baseUrl: "http://10.0.0.5:8000/v1",
      enabled: true,
      status,
      checkedAt: null,
      models: models.map((id) => ({ id })),
    },
  ];
  const servers = { rtx: { enabled: true } };
  const check = (modelSlug: string, snapshots: ReadonlyArray<InferenceServerSnapshot>) =>
    inferenceModelNotServed({ serverId: rtx, modelSlug, servers, snapshots });

  it("reports a model a ready server no longer lists, with what it serves now", () => {
    expect(check("ollama/glm-5", snapshot(["qwen3:32b", "deepseek-v4"]))).toEqual({
      id: rtx,
      name: "RTX box",
      model: "ollama/glm-5",
      served: ["qwen3:32b", "deepseek-v4"],
    });
  });

  it("summarizes what a server serves", () => {
    expect(describeServedModels(["a", "b"])).toBe("a, b");
    expect(describeServedModels(["a", "b", "c", "d", "e"])).toBe("a, b, c and 2 more");
  });

  it("matches a listed id exactly or after a provider prefix", () => {
    expect(check("qwen3:32b", snapshot(["qwen3:32b"]))).toBeNull();
    expect(check("ollama/qwen3:32b", snapshot(["qwen3:32b"]))).toBeNull();
  });

  it("says nothing while the server is off, unchecked, down or lists nothing", () => {
    expect(check("glm-5", snapshot(["qwen3"], "checking"))).toBeNull();
    expect(check("glm-5", snapshot(["qwen3"], "unreachable"))).toBeNull();
    expect(check("glm-5", snapshot([]))).toBeNull();
    expect(
      inferenceModelNotServed({
        serverId: rtx,
        modelSlug: "glm-5",
        servers: { rtx: { enabled: false } },
        snapshots: snapshot(["qwen3"]),
      }),
    ).toBeNull();
    expect(
      inferenceModelNotServed({
        serverId: undefined,
        modelSlug: "glm-5",
        servers,
        snapshots: snapshot(["qwen3"]),
      }),
    ).toBeNull();
  });
});
