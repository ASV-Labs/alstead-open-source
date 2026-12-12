import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type InferenceApiProtocol,
  type InferenceServerConfig,
  type InferenceServerSnapshot,
  InferenceServerId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as InferenceGateway from "@t3tools/provider-core/server/inferenceGateway";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as InferenceGatewayAccess from "./InferenceGatewayAccess.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";

const rtx = InferenceServerId.make("rtx");
const pi = ProviderInstanceId.make("pi_local");

const ready: InferenceServerSnapshot = {
  id: rtx,
  displayName: "rtx",
  baseUrl: "http://localhost:8888/v1",
  enabled: true,
  status: "ready",
  checkedAt: null,
  models: [
    {
      id: "GLM-5.3-Flash",
      servedContextWindow: 813056,
      trainedContextWindow: 1_000_000,
      reasoningEfforts: ["high", "low"],
      capabilities: {
        image: { supported: true, source: "checked", checkedAt: "2026-11-07T00:00:00Z" },
      },
    },
    { id: "tiny", capabilities: { image: { supported: false, source: "reported" } } },
    { id: "unchecked" },
  ],
  apiProtocols: ["chat-completions", "messages"],
};

const layerFor = (
  snapshot: InferenceServerSnapshot,
  enabled = true,
  options: {
    readonly baseUrl?: string;
    readonly registered?: boolean;
    readonly mark?: "local" | "cloud";
  } = {},
) =>
  InferenceGatewayAccess.layer.pipe(
    Layer.provide([
      NodeCrypto.layer,
      ServerSettings.layerTest({
        inferenceServers:
          options.registered === false
            ? {}
            : {
                [rtx]: {
                  baseUrl: options.baseUrl ?? "http://localhost:8888/v1",
                  apiKey: "",
                  enabled,
                },
              },
        providerInstances: {
          [pi]: {
            driver: ProviderDriverKind.make("pi"),
            inferenceServerId: rtx,
            ...(options.mark === undefined ? {} : { inference: options.mark }),
          },
        },
      }),
      Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
        current: Effect.succeed([snapshot]),
      }),
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({
        issueBackgroundInference: ({ id: serverId, config }, holder) =>
          Effect.succeed({
            serverId,
            pinnedTo: config.baseUrl,
            baseUrl: "http://t3/inference/rtx/v1",
            token: holder === undefined ? "bg" : `instance:${holder}`,
          }),
      }),
    ]),
  );

const access = (
  snapshot: InferenceServerSnapshot,
  enabled = true,
  protocol: InferenceApiProtocol = "chat-completions",
) =>
  Effect.gen(function* () {
    const service = yield* InferenceGateway.InferenceGatewayAccess;
    const managed = yield* service.managedServer(pi, protocol);
    const background = yield* Effect.scoped(service.backgroundCredential(pi, protocol));
    return { managed, background };
  }).pipe(Effect.provide(layerFor(snapshot, enabled)));

it.effect(
  "manages a linked server only while it is enabled, ready, and serves the harness's protocol",
  () =>
    Effect.gen(function* () {
      const managed = yield* access(ready);
      expect(managed.managed).toEqual({
        serverId: rtx,
        displayName: "rtx",
        models: [
          {
            id: "GLM-5.3-Flash",
            contextWindow: 813056,
            reasoningEfforts: ["high", "low"],
            images: true,
          },
          { id: "tiny", images: false },
          { id: "unchecked" },
        ],
      });
      expect(managed.background?.credential.token).toBe("bg");

      for (const unmanaged of [
        yield* access(ready, false),
        yield* access({ ...ready, status: "unreachable" }),
        yield* access({ ...ready, apiProtocols: ["messages"] }),
        yield* access({ ...ready, models: [] }),
        yield* access(ready, true, "responses"),
      ]) {
        expect(unmanaged).toEqual({ managed: undefined, background: undefined });
      }
    }),
);

it.effect("says why a linked server is not managed, and issues instance credentials", () =>
  Effect.gen(function* () {
    const service = yield* InferenceGateway.InferenceGatewayAccess;
    expect(yield* service.resolve(pi, "responses")).toEqual({
      managed: false,
      reason: "Model server rtx does not serve the OpenAI Responses API this provider needs.",
      local: true,
    });
    expect(yield* service.resolve(ProviderInstanceId.make("unlinked"), "responses")).toBe(
      undefined,
    );
    const held = yield* Effect.scoped(service.instanceCredential(pi, "chat-completions"));
    expect(held?.credential).toMatchObject({
      token: `instance:${pi}`,
      pinnedTo: "http://localhost:8888/v1",
    });
  }).pipe(Effect.provide(layerFor(ready))),
);

it.effect(
  "an unusable link keeps a local instance waiting, unless it is cloud by its own rule",
  () =>
    Effect.gen(function* () {
      const resolveWith = (
        snapshot: InferenceServerSnapshot,
        enabled: boolean,
        options: Parameters<typeof layerFor>[2] = {},
      ) =>
        Effect.gen(function* () {
          const service = yield* InferenceGateway.InferenceGatewayAccess;
          return yield* service.resolve(pi, "chat-completions");
        }).pipe(Effect.provide(layerFor(snapshot, enabled, options)));
      const down = { ...ready, status: "unreachable" } as const;

      // A server on this network that is down: the instance is local and waits.
      expect(yield* resolveWith(down, true)).toEqual({
        managed: false,
        reason: "Model server rtx is not ready.",
        local: true,
      });
      // Turning the server off makes an unmarked instance cloud again.
      expect(yield* resolveWith(ready, false)).toEqual({
        managed: false,
        reason: "Model server rtx is off.",
      });
      // The user's "local" mark still counts with the server off.
      expect(yield* resolveWith(ready, false, { mark: "local" })).toMatchObject({ local: true });
      // A removed server is not a choice to use the cloud, unless the user marked it cloud.
      expect(yield* resolveWith(down, true, { registered: false })).toEqual({
        managed: false,
        reason: "Model server rtx is no longer registered.",
        local: true,
      });
      expect(yield* resolveWith(down, true, { registered: false, mark: "cloud" })).toEqual({
        managed: false,
        reason: "Model server rtx is no longer registered.",
      });
      // A server on a public host does not make the instance local.
      expect(
        yield* resolveWith(down, true, { baseUrl: "https://models.example.com/v1" }),
      ).not.toHaveProperty("local");
    }),
);

it.effect("lists a ready fallback's models while the linked server is down, and only then", () => {
  const spare = InferenceServerId.make("spare");
  const spareReady: InferenceServerSnapshot = {
    ...ready,
    id: spare,
    displayName: "spare",
    baseUrl: "http://spare.lan:8000/v1",
    models: [{ id: "GLM-5.3-Flash", servedContextWindow: 131072 }],
  };
  const down: InferenceServerSnapshot = { ...ready, status: "unreachable", models: [] };
  const layerWith = (
    snapshots: ReadonlyArray<InferenceServerSnapshot>,
    options: { readonly linkedEnabled?: boolean; readonly spareEnabled?: boolean } = {},
  ) =>
    InferenceGatewayAccess.layer.pipe(
      Layer.provide([
        NodeCrypto.layer,
        ServerSettings.layerTest({
          inferenceServers: {
            [rtx]: {
              baseUrl: "http://localhost:8888/v1",
              apiKey: "",
              enabled: options.linkedEnabled ?? true,
              fallbackServerId: spare,
            },
            [spare]: {
              baseUrl: "http://spare.lan:8000/v1",
              apiKey: "",
              enabled: options.spareEnabled ?? true,
            },
          },
          providerInstances: {
            [pi]: { driver: ProviderDriverKind.make("pi"), inferenceServerId: rtx },
          },
        }),
        Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
          current: Effect.succeed(snapshots),
        }),
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          issueBackgroundInference: ({ id: serverId, config }) =>
            Effect.succeed({
              serverId,
              pinnedTo: config.baseUrl,
              baseUrl: `http://t3/inference/${serverId}/v1`,
              token: "bg",
            }),
        }),
      ]),
    );
  const managedWith = (...args: Parameters<typeof layerWith>) =>
    Effect.gen(function* () {
      const service = yield* InferenceGateway.InferenceGatewayAccess;
      const managed = yield* service.managedServer(pi, "chat-completions");
      const background = yield* Effect.scoped(service.backgroundCredential(pi, "chat-completions"));
      return { managed, background };
    }).pipe(Effect.provide(layerWith(...args)));

  return Effect.gen(function* () {
    // Down with a ready fallback: the linked server's name, the fallback's models, and a
    // credential for the linked server, whose requests the gateway sends on to the fallback.
    const covered = yield* managedWith([down, spareReady]);
    expect(covered.managed).toEqual({
      serverId: rtx,
      displayName: "rtx",
      models: [{ id: "GLM-5.3-Flash", contextWindow: 131072 }],
    });
    expect(covered.background?.credential.serverId).toBe(rtx);

    // Ready: its own models, not the fallback's.
    const own = yield* managedWith([ready, spareReady]);
    expect(own.managed?.models[0]?.contextWindow).toBe(813056);

    // A server the user turned off stays off; a fallback that is off, down or speaks another
    // protocol doesn't stand in.
    for (const unmanaged of [
      yield* managedWith([down, spareReady], { linkedEnabled: false }),
      yield* managedWith([down, spareReady], { spareEnabled: false }),
      yield* managedWith([down, { ...spareReady, status: "unreachable" }]),
      yield* managedWith([down, { ...spareReady, apiProtocols: ["messages"] }]),
      yield* managedWith([down]),
    ]) {
      expect(unmanaged).toEqual({ managed: undefined, background: undefined });
    }
  });
});

it.effect(
  "the route key's pinned part follows every pinned setting, not the server's health",
  () => {
    const spare = InferenceServerId.make("spare");
    const base: InferenceServerConfig = {
      baseUrl: "http://localhost:8888/v1",
      apiKey: "sk-first",
      enabled: true,
    };
    const routeKeyWith = (config: InferenceServerConfig | undefined, snapshot = ready) =>
      Effect.gen(function* () {
        const service = yield* InferenceGateway.InferenceGatewayAccess;
        return yield* service.routeKey(pi, "chat-completions");
      }).pipe(
        Effect.provide(
          InferenceGatewayAccess.layer.pipe(
            Layer.provide([
              NodeCrypto.layer,
              ServerSettings.layerTest({
                inferenceServers: config === undefined ? {} : { [rtx]: config },
                providerInstances: {
                  [pi]: { driver: ProviderDriverKind.make("pi"), inferenceServerId: rtx },
                },
              }),
              Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
                current: Effect.succeed([snapshot]),
              }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({}),
            ]),
          ),
        ),
      );

    return Effect.gen(function* () {
      const first = yield* routeKeyWith(base);
      expect(yield* routeKeyWith({ ...base })).toEqual(first);
      expect(JSON.stringify(first)).not.toContain("sk-first");

      const changed = [
        yield* routeKeyWith({ ...base, baseUrl: "http://10.0.0.5:8888/v1" }),
        yield* routeKeyWith({ ...base, apiKey: "sk-second" }),
        yield* routeKeyWith({ ...base, apiKey: "" }),
        yield* routeKeyWith({ ...base, enabled: false }),
        yield* routeKeyWith({ ...base, fallbackServerId: spare }),
        yield* routeKeyWith({ ...base, watchdog: { enabled: false } }),
        yield* routeKeyWith({ ...base, maxConcurrency: 2 }),
        yield* routeKeyWith(undefined),
      ].map((key) => key.pinned);
      for (const pinned of changed) expect(pinned).not.toBe(first.pinned);
      expect(new Set(changed).size).toBe(changed.length);
      expect(changed[1]).not.toContain("sk-second");

      // Going down or serving other models changes only what is offered.
      for (const snapshot of [
        { ...ready, status: "unreachable" as const, models: [] },
        { ...ready, models: [{ id: "tiny" }] },
      ]) {
        const key = yield* routeKeyWith(base, snapshot);
        expect(key.pinned).toBe(first.pinned);
        expect(key.offered).not.toBe(first.offered);
      }
    });
  },
);
