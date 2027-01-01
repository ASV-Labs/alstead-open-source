import { describe, expect, it } from "vite-plus/test";
import {
  InferenceServerId,
  ProviderDriverKind,
  ProviderInstanceId,
  type InferenceDiscoveredServer,
  type ServerSettings,
} from "@alstead/contracts";

import {
  findServerRequestOutcome,
  inferenceServerDownNotice,
  inferenceServerMoveDropsKey,
  isOnThisComputer,
  knownServerModelIds,
  localModelAgents,
  localModelDefaultOffer,
  localModelSetupComputers,
  offersLocalModelInPicker,
  localModelSetupRequestOutcome,
  localModelSetupWrite,
  planLocalModelSetup,
  repairCandidates,
} from "./localModelSetup.logic";

const REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";
const pi = ProviderDriverKind.make("pi");
const opencode = ProviderDriverKind.make("opencode");
const codex = ProviderDriverKind.make("codex");
const ollama = InferenceServerId.make("ollama");
const found: InferenceDiscoveredServer = {
  baseUrl: "http://localhost:11434/v1",
  engine: "Ollama",
  models: [{ id: "qwen3" }],
  apiProtocols: ["chat-completions"],
};
const empty: Pick<ServerSettings, "inferenceServers" | "providerInstances"> = {
  inferenceServers: {},
  providerInstances: {},
};

describe("localModelAgents", () => {
  it("offers only agents installed and turned on that speak an API the server answered", () => {
    const agents = localModelAgents(
      found,
      [
        { driver: pi, installed: true, enabled: true },
        { driver: opencode, installed: true, enabled: false },
        { driver: codex, installed: true, enabled: true },
      ],
      "rtx",
    );
    expect(agents.map(({ driver, unavailableReason }) => [driver, unavailableReason])).toEqual([
      [pi, undefined],
      [opencode, "OpenCode is turned off on rtx."],
      [codex, "The server did not answer the OpenAI Responses API Codex needs."],
    ]);
    expect(localModelAgents(found, [], "rtx")[0]?.unavailableReason).toBe(
      "Pi is not installed on rtx.",
    );
  });

  it("distinguishes disabled unprobed OpenCode from not-installed OpenCode (P1-6a)", () => {
    const disabledUnprobed = localModelAgents(
      found,
      [
        // OpenCode skips CLI probing when disabled in settings, so `installed` reports false.
        { driver: opencode, installed: false, enabled: false },
      ],
      "Mac Studio",
    );
    expect(disabledUnprobed.find((a) => a.driver === opencode)?.unavailableReason).toBe(
      "OpenCode is turned off on Mac Studio.",
    );

    const enabledMissing = localModelAgents(
      found,
      [{ driver: opencode, installed: false, enabled: true }],
      "Mac Studio",
    );
    expect(enabledMissing.find((a) => a.driver === opencode)?.unavailableReason).toBe(
      "OpenCode is not installed on Mac Studio.",
    );
  });
});

describe("localModelDefaultOffer", () => {
  const link = {
    instanceId: ProviderInstanceId.make("pi-ollama"),
    mutation: null,
    modelSlug: "t3-ollama/qwen3",
  };

  it("ticks the box when there is no default to replace", () => {
    expect(localModelDefaultOffer(null, link)).toEqual({ ticked: true, replaces: null });
    expect(localModelDefaultOffer(undefined, link)).toEqual({ ticked: true, replaces: null });
    expect(
      localModelDefaultOffer({ instanceId: link.instanceId, model: link.modelSlug }, link),
    ).toEqual({ ticked: true, replaces: null });
  });

  it("leaves another default alone unless asked, and keeps it to put back", () => {
    const current = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    expect(localModelDefaultOffer(current, link)).toEqual({ ticked: false, replaces: current });
    expect(
      localModelDefaultOffer({ instanceId: link.instanceId, model: "t3-ollama/glm" }, link),
    ).toEqual({
      ticked: false,
      replaces: { instanceId: link.instanceId, model: "t3-ollama/glm" },
    });
  });
});

describe("planLocalModelSetup", () => {
  it("registers the server and links a new Pi instance, written in one update", () => {
    const plan = planLocalModelSetup({
      settings: empty,
      server: found,
      modelId: "qwen3",
      agent: { driver: pi, label: "Pi" },
    });
    expect(plan).not.toBeNull();
    const instanceId = ProviderInstanceId.make("pi-ollama");
    expect(localModelSetupWrite(plan!, true)).toEqual({
      patch: {
        inferenceServers: {
          ollama: {
            displayName: "Ollama",
            baseUrl: "http://localhost:11434/v1",
            apiKey: "",
            enabled: true,
          },
        },
        defaultModelSelection: { instanceId, model: "alstead-ollama/qwen3" },
      },
      providerInstanceMutation: {
        operation: "create",
        instanceId,
        instance: {
          driver: pi,
          displayName: "Pi · Ollama",
          inferenceServerId: ollama,
          enabled: true,
        },
      },
    });
    expect(localModelSetupWrite(plan!, false)?.patch).not.toHaveProperty("defaultModelSelection");
  });

  it("reuses the server and linked instance already there, so a second run only sets the default", () => {
    const settings = {
      inferenceServers: {
        [ollama]: { baseUrl: "http://127.0.0.1:11434/v1/", apiKey: "", enabled: true },
      },
      providerInstances: {
        [ProviderInstanceId.make("codex-local")]: { driver: codex, inferenceServerId: ollama },
      },
    };
    const plan = planLocalModelSetup({
      settings,
      server: found,
      modelId: "qwen3",
      agent: { driver: codex, label: "Codex" },
    });
    expect(localModelSetupWrite(plan!, false)).toBeNull();
    expect(localModelSetupWrite(plan!, true)).toEqual({
      patch: {
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex-local"),
          model: "qwen3",
        },
      },
    });
  });

  it("turns a registered server and its linked instance back on", () => {
    const instanceId = ProviderInstanceId.make("pi-ollama");
    const plan = planLocalModelSetup({
      settings: {
        inferenceServers: {
          [ollama]: { baseUrl: found.baseUrl, apiKey: "", enabled: false },
        },
        providerInstances: {
          [instanceId]: { driver: pi, inferenceServerId: ollama, enabled: false },
        },
      },
      server: { ...found, registeredServerId: ollama },
      modelId: "qwen3",
      agent: { driver: pi, label: "Pi" },
    });
    expect(localModelSetupWrite(plan!, false)).toEqual({
      patch: {
        inferenceServers: { ollama: { baseUrl: found.baseUrl, apiKey: "", enabled: true } },
      },
      providerInstanceMutation: {
        operation: "upsert",
        instanceId,
        instance: { driver: pi, inferenceServerId: ollama, enabled: true },
      },
    });
  });

  it("creates OpenCode · Ollama with enabled: true and re-enables legacy opencode links without enabled flag (P1-6a)", () => {
    const createdPlan = planLocalModelSetup({
      settings: empty,
      server: found,
      modelId: "qwen3",
      agent: { driver: opencode, label: "OpenCode" },
    });
    expect(createdPlan).not.toBeNull();
    expect(localModelSetupWrite(createdPlan!, true)?.providerInstanceMutation).toEqual({
      operation: "create",
      instanceId: ProviderInstanceId.make("opencode-ollama"),
      instance: {
        driver: opencode,
        displayName: "OpenCode · Ollama",
        inferenceServerId: ollama,
        enabled: true,
      },
    });

    const legacyId = ProviderInstanceId.make("opencode-ollama");
    const legacyPlan = planLocalModelSetup({
      settings: {
        inferenceServers: {
          [ollama]: { baseUrl: found.baseUrl, apiKey: "", enabled: true },
        },
        providerInstances: {
          [legacyId]: { driver: opencode, inferenceServerId: ollama },
        },
      },
      server: { ...found, registeredServerId: ollama },
      modelId: "qwen3",
      agent: { driver: opencode, label: "OpenCode" },
    });
    expect(localModelSetupWrite(legacyPlan!, false)?.providerInstanceMutation).toEqual({
      operation: "upsert",
      instanceId: legacyId,
      instance: { driver: opencode, inferenceServerId: ollama, enabled: true },
    });
  });

  it("picks free ids beside servers and instances that already use the name", () => {
    const plan = planLocalModelSetup({
      settings: {
        inferenceServers: {
          [ollama]: { baseUrl: "http://10.0.0.5:11434/v1", apiKey: "", enabled: true },
        },
        providerInstances: {},
      },
      server: found,
      modelId: "qwen3",
      agent: null,
    });
    expect(plan).toMatchObject({
      serverId: "ollama-11434",
      serverName: "Ollama :11434",
      link: null,
    });
  });
});

describe("repairCandidates", () => {
  const moved: InferenceDiscoveredServer = {
    baseUrl: "http://localhost:8081/v1",
    models: [{ id: "glm" }],
  };
  const other: InferenceDiscoveredServer = {
    baseUrl: "http://localhost:1234/v1",
    models: [{ id: "llama" }],
  };
  const owned: InferenceDiscoveredServer = {
    ...other,
    baseUrl: "http://localhost:8000/v1",
    registeredServerId: InferenceServerId.make("vllm"),
  };

  it("lists unclaimed servers, the one serving a known model first", () => {
    const rtx = InferenceServerId.make("rtx");
    const locked: InferenceDiscoveredServer = {
      baseUrl: "http://localhost:9000/v1",
      needsKey: true,
      models: [],
    };
    const empty: InferenceDiscoveredServer = { baseUrl: "http://localhost:9001/v1", models: [] };
    const result = repairCandidates(
      [locked, empty, other, owned, moved],
      rtx,
      knownServerModelIds(rtx, [{ model: "t3-rtx/glm" }, { model: "t3-vllm/llama" }, null]),
    );
    expect(result).toEqual({
      back: false,
      candidates: [
        { server: moved, sameModel: true },
        { server: locked, sameModel: false },
        { server: other, sameModel: false },
      ],
    });
  });

  it("says when the server answers again at its own address", () => {
    expect(repairCandidates([owned], InferenceServerId.make("vllm"), new Set()).back).toBe(true);
  });
});

describe("addresses", () => {
  it("reads only loopback addresses as this computer", () => {
    expect(isOnThisComputer("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isOnThisComputer("http://localhost:8080/v1")).toBe(true);
    expect(isOnThisComputer("http://10.0.0.5:8080/v1")).toBe(false);
  });

  it("drops a saved key when the move changes the origin, even only its port", () => {
    const config = { baseUrl: "http://localhost:8080/v1", apiKey: REDACTED, enabled: true };
    expect(inferenceServerMoveDropsKey(config, "http://localhost:8081/v1")).toBe(true);
    expect(inferenceServerMoveDropsKey(config, "http://localhost:8080/v2")).toBe(false);
    expect(inferenceServerMoveDropsKey({ ...config, apiKey: "" }, "http://localhost:1/v1")).toBe(
      false,
    );
  });
});

describe("where Use a local model can open", () => {
  const granted = { inferenceDiscovery: true, mayManageProviders: true } as const;

  it("offers the palette entry only on computers that can search and where providers may be managed", () => {
    const computers = [
      { label: "Laptop", ...granted },
      { label: "Build box", inferenceDiscovery: true, mayManageProviders: false },
      { label: "Old server", inferenceDiscovery: false, mayManageProviders: true },
      { label: "Loading", inferenceDiscovery: undefined, mayManageProviders: true },
    ];
    expect(localModelSetupComputers(computers).map((computer) => computer.label)).toEqual([
      "Laptop",
    ]);
  });

  it("opens a link's request where the grant and capability allow, and drops it elsewhere", () => {
    const base = {
      ...granted,
      phase: "connected" as const,
      projectScoped: false,
      grantsPending: false,
    };
    expect(localModelSetupRequestOutcome({ ...base })).toBe("open");
    expect(localModelSetupRequestOutcome({ ...base, mayManageProviders: false })).toBe("drop");
    expect(localModelSetupRequestOutcome({ ...base, inferenceDiscovery: false })).toBe("drop");
    expect(localModelSetupRequestOutcome({ ...base, projectScoped: true })).toBe("drop");
    expect(localModelSetupRequestOutcome({ ...base, phase: "offline" })).toBe("drop");
    expect(localModelSetupRequestOutcome({ ...base, phase: null })).toBe("drop");
  });

  it("waits while the computer connects or its grants and config load", () => {
    const base = {
      ...granted,
      phase: "connected" as const,
      projectScoped: false,
      grantsPending: false,
    };
    expect(localModelSetupRequestOutcome({ ...base, phase: "reconnecting" })).toBe("wait");
    expect(
      localModelSetupRequestOutcome({ ...base, grantsPending: true, mayManageProviders: false }),
    ).toBe("wait");
    expect(localModelSetupRequestOutcome({ ...base, inferenceDiscovery: undefined })).toBe("wait");
  });
});

describe("the composer's notice for a model server that isn't answering", () => {
  const granted = { inferenceDiscovery: true, mayManageProviders: true } as const;
  const servers = {
    ollama: { baseUrl: "http://localhost:11434/v1", enabled: true },
    lan: { baseUrl: "http://10.0.0.5:11434/v1", enabled: true },
    off: { baseUrl: "http://localhost:8080/v1", enabled: false },
    covered: {
      baseUrl: "http://localhost:8000/v1",
      enabled: true,
      fallbackServerId: InferenceServerId.make("spare"),
    },
    spare: { baseUrl: "http://10.0.0.6:8000/v1", enabled: true },
  };
  const snapshot = (
    id: string,
    status: "ready" | "unreachable" | "error" | "checking",
    models: ReadonlyArray<string> = [],
  ) => ({
    id: InferenceServerId.make(id),
    displayName: id,
    status,
    models: models.map((model) => ({ id: model })),
    apiProtocols: ["chat-completions" as const],
  });
  const down = [
    snapshot("ollama", "unreachable"),
    snapshot("lan", "error"),
    snapshot("off", "error"),
    snapshot("covered", "unreachable"),
    snapshot("spare", "ready", ["qwen3"]),
  ];
  const notice = (serverId: string | undefined, overrides: object = {}) =>
    inferenceServerDownNotice({
      ...granted,
      serverId,
      modelSlug: "t3-ollama/qwen3",
      protocol: "chat-completions",
      servers,
      snapshots: down,
      ...overrides,
    });

  it("offers Find server for a server on this computer to someone who may move it", () => {
    expect(notice("ollama")).toEqual({
      id: "ollama",
      name: "ollama",
      canFind: true,
      mayManage: true,
    });
  });

  it("tells everyone, offering Find server only with the grant, the capability and a local address", () => {
    expect(notice("ollama", { mayManageProviders: false })).toMatchObject({
      canFind: false,
      mayManage: false,
    });
    expect(notice("ollama", { inferenceDiscovery: false })).toMatchObject({
      canFind: false,
      mayManage: true,
    });
    expect(notice("lan")).toMatchObject({ id: "lan", canFind: false, mayManage: true });
  });

  it("says nothing for a server that answers, is off or isn't registered", () => {
    expect(notice("ollama", { snapshots: [snapshot("ollama", "ready")] })).toBeNull();
    expect(notice("ollama", { snapshots: [snapshot("ollama", "checking")] })).toBeNull();
    expect(notice("off")).toBeNull();
    expect(notice("gone")).toBeNull();
    expect(notice(undefined)).toBeNull();
  });

  it("stays quiet while a ready fallback serves the model in the agent's API", () => {
    expect(notice("covered")).toBeNull();
    expect(notice("covered", { modelSlug: "t3-covered/llama3" })).not.toBeNull();
    expect(notice("covered", { protocol: "responses" })).not.toBeNull();
    expect(notice("covered", { protocol: undefined })).not.toBeNull();
    expect(
      notice("covered", { snapshots: [snapshot("covered", "error"), snapshot("spare", "error")] }),
    ).not.toBeNull();
    expect(
      notice("covered", { servers: { ...servers, spare: { ...servers.spare, enabled: false } } }),
    ).not.toBeNull();
  });

  it("opens Find server from a link only for a server registered on that computer itself", () => {
    const base = {
      ...granted,
      phase: "connected" as const,
      projectScoped: false,
      grantsPending: false,
    };
    expect(findServerRequestOutcome({ ...base, server: servers.ollama })).toBe("open");
    expect(findServerRequestOutcome({ ...base, server: servers.lan })).toBe("drop");
    expect(findServerRequestOutcome({ ...base, server: undefined })).toBe("drop");
    expect(
      findServerRequestOutcome({ ...base, mayManageProviders: false, server: servers.ollama }),
    ).toBe("drop");
    expect(findServerRequestOutcome({ ...base, grantsPending: true, server: servers.ollama })).toBe(
      "wait",
    );
  });
});

describe("Use a local model in the model picker", () => {
  const granted = { inferenceDiscovery: true, mayManageProviders: true } as const;

  it("shows only until the computer has a model server", () => {
    expect(offersLocalModelInPicker({ ...granted, servers: {} })).toBe(true);
    expect(
      offersLocalModelInPicker({
        ...granted,
        servers: { ollama: { baseUrl: "http://localhost:11434/v1", enabled: false } },
      }),
    ).toBe(false);
  });

  it("stays hidden without the grant or the capability, or before settings arrive", () => {
    expect(offersLocalModelInPicker({ ...granted, mayManageProviders: false, servers: {} })).toBe(
      false,
    );
    expect(offersLocalModelInPicker({ ...granted, inferenceDiscovery: false, servers: {} })).toBe(
      false,
    );
    expect(offersLocalModelInPicker({ ...granted, servers: undefined })).toBe(false);
  });
});
