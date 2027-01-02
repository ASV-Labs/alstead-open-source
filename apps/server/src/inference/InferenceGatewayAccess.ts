/**
 * InferenceGatewayAccess — how provider adapters reach a linked model server through the
 * gateway. An instance's server is managed for a harness only while it is enabled, ready, lists
 * models and routes the protocol that harness speaks, or, while it is down, its fallback does;
 * otherwise the adapter runs as before and the reason says why. A managed server's models, context windows and reasoning levels come from the
 * probe, so harnesses list them without any model configuration on the host.
 *
 * @module inference/InferenceGatewayAccess
 */
import {
  isLocalProviderInstance,
  type InferenceApiProtocol,
  type InferenceServerConfig,
  type InferenceServerId,
  type InferenceServerSnapshot,
  type ProviderInstanceId,
  type ServerSettings,
} from "@alstead/contracts";
import * as InferenceGateway from "@alstead/provider-core/server/inferenceGateway";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";

const PROTOCOL_NAMES: Record<InferenceApiProtocol, string> = {
  "chat-completions": "OpenAI Chat Completions",
  completions: "OpenAI Completions",
  responses: "OpenAI Responses",
  messages: "Anthropic Messages",
};

/** Undefined when nothing is linked; otherwise whether the gateway can carry the protocol. */
function resolveManagedServer(
  settings: ServerSettings,
  snapshots: ReadonlyArray<InferenceServerSnapshot>,
  serverId: InferenceServerId | undefined,
  protocol: InferenceApiProtocol,
): InferenceGateway.ManagedServerResolution | undefined {
  if (serverId === undefined) return undefined;
  const snapshot = snapshots.find((candidate) => candidate.id === serverId);
  const name = snapshot?.displayName ?? serverId;
  const unmanaged = (reason: string) => ({ managed: false, reason }) as const;
  if (settings.inferenceServers[serverId] === undefined) {
    return unmanaged(`Model server ${name} is no longer registered.`);
  }
  if (settings.inferenceServers[serverId]?.enabled !== true) {
    return unmanaged(`Model server ${name} is off.`);
  }
  // A session that starts while its server is down lists what the fallback serves, under the
  // linked server's name: the gateway sends its requests to the fallback while the server stays
  // down (InferenceRouting), and discovery runs again once it is back.
  const fallbackFor = () => {
    const fallbackId = settings.inferenceServers[serverId]?.fallbackServerId;
    if (fallbackId === undefined || settings.inferenceServers[fallbackId]?.enabled !== true) {
      return undefined;
    }
    const fallback = snapshots.find((candidate) => candidate.id === fallbackId);
    return fallback?.status === "ready" &&
      fallback.apiProtocols?.includes(protocol) === true &&
      fallback.models.length > 0
      ? fallback
      : undefined;
  };
  const source = snapshot?.status === "ready" ? snapshot : fallbackFor();
  if (source === undefined) return unmanaged(`Model server ${name} is not ready.`);
  if (source.apiProtocols?.includes(protocol) !== true) {
    return unmanaged(
      `Model server ${name} does not serve the ${PROTOCOL_NAMES[protocol]} API this provider needs.`,
    );
  }
  if (source.models.length === 0) return unmanaged(`Model server ${name} lists no models.`);
  const engineLower = source.engine?.trim().toLowerCase() ?? "";
  const isLocalServer =
    source.onThisComputer === true ||
    engineLower === "ollama" ||
    engineLower === "lm studio" ||
    engineLower === "llama.cpp" ||
    engineLower === "mlx" ||
    engineLower === "vllm" ||
    engineLower === "sglang";
  return {
    managed: true,
    server: {
      serverId,
      displayName: snapshot?.displayName ?? name,
      models: source.models.map((model) => {
        const effectiveContextWindow =
          model.servedContextWindow !== undefined
            ? model.servedContextWindow
            : isLocalServer
              ? model.trainedContextWindow !== undefined && model.trainedContextWindow > 0
                ? Math.min(
                    model.trainedContextWindow,
                    (model.sizeBytes ?? 0) >= 4_500_000_000 ? 16_384 : 32_768,
                  )
                : 16_384
              : undefined;
        return {
          id: model.id,
          ...(effectiveContextWindow === undefined
            ? {}
            : { contextWindow: effectiveContextWindow }),
          ...(model.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: model.maxOutputTokens }),
          ...(model.reasoningEfforts === undefined
            ? {}
            : { reasoningEfforts: model.reasoningEfforts }),
          ...(model.capabilities?.image === undefined
            ? {}
            : { images: model.capabilities.image.supported }),
        };
      }),
    },
  };
}

/**
 * Whether an instance whose linked server is unusable still runs local models, so a harness must
 * wait rather than use its own sign-in. The user's mark decides when set. Without one, a removed
 * server is not a choice to use the cloud, and otherwise the link's own locality rule applies, so
 * turning a server off makes an unmarked instance cloud again.
 */
function waitsForServer(
  instance: ServerSettings["providerInstances"][ProviderInstanceId] | undefined,
  inferenceServers: ServerSettings["inferenceServers"],
): boolean {
  if (instance?.inference !== undefined) return instance.inference === "local";
  const serverId = instance?.inferenceServerId;
  if (serverId !== undefined && inferenceServers[serverId] === undefined) return true;
  return isLocalProviderInstance(instance, inferenceServers);
}

/**
 * `offered` is what the gateway offers now, which moves with the server's health and models.
 * `pinned` is the linked server's settings as a credential pins them, with the key replaced by its
 * hash; it does not depend on whether the server is up.
 */
function routeKeyOf(
  resolution: InferenceGateway.ManagedServerResolution,
  serverId: InferenceServerId,
  config: InferenceServerConfig | undefined,
  keyHash: string | null,
): InferenceGateway.InferenceRouteKey {
  return {
    offered: JSON.stringify(resolution),
    pinned: JSON.stringify(
      config === undefined
        ? { serverId, registered: false }
        : {
            serverId,
            baseUrl: config.baseUrl,
            enabled: config.enabled,
            keyHash,
            fallbackServerId: config.fallbackServerId ?? null,
            watchdog: config.watchdog?.enabled ?? null,
            maxConcurrency: config.maxConcurrency ?? null,
          },
    ),
  };
}

const UNLINKED_ROUTE_KEY: InferenceGateway.InferenceRouteKey = { offered: "null", pinned: "null" };

const bytesToHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const make = Effect.gen(function* () {
  const settingsService = yield* Settings.ServerSettingsService;
  const registry = yield* InferenceServerRegistry.InferenceServerRegistry;
  const credentials = yield* McpSessionRegistry.McpSessionRegistry;
  const crypto = yield* Crypto.Crypto;

  // Traced by the named callers below.
  const resolveWithSettings = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    protocol: InferenceApiProtocol,
  ) {
    const settings = yield* settingsService.getSettings.pipe(Effect.option);
    if (settings._tag === "None") return undefined;
    const instance = settings.value.providerInstances[instanceId];
    const serverId = instance?.inferenceServerId;
    const resolved = resolveManagedServer(
      settings.value,
      yield* registry.current,
      serverId,
      protocol,
    );
    if (resolved === undefined || serverId === undefined) return undefined;
    const resolution: InferenceGateway.ManagedServerResolution =
      !resolved.managed && waitsForServer(instance, settings.value.inferenceServers)
        ? { ...resolved, local: true }
        : resolved;
    return { resolution, settings: settings.value, serverId };
  });
  const resolve = Effect.fn("InferenceGatewayAccess.resolve")(function* (
    instanceId: ProviderInstanceId,
    protocol: InferenceApiProtocol,
  ) {
    return (yield* resolveWithSettings(instanceId, protocol))?.resolution;
  });
  const managedServer = (instanceId: ProviderInstanceId, protocol: InferenceApiProtocol) =>
    resolve(instanceId, protocol).pipe(
      Effect.map((resolution) => (resolution?.managed === true ? resolution.server : undefined)),
    );
  // Traced by the two named callers below.
  const credentialFor = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    protocol: InferenceApiProtocol,
    holder: ProviderInstanceId | undefined,
  ) {
    const resolved = yield* resolveWithSettings(instanceId, protocol);
    if (resolved?.resolution.managed !== true) return undefined;
    const { server } = resolved.resolution;
    const id = server.serverId as InferenceServerId;
    const config = resolved.settings.inferenceServers[id];
    if (config === undefined) return undefined;
    const credential = yield* credentials.issueBackgroundInference({ id, config }, holder);
    return { server, credential };
  });

  return InferenceGateway.InferenceGatewayAccess.of({
    resolve,
    managedServer,
    routeKey: Effect.fn("InferenceGatewayAccess.routeKey")(function* (instanceId, protocol) {
      const resolved = yield* resolveWithSettings(instanceId, protocol);
      if (resolved === undefined) return UNLINKED_ROUTE_KEY;
      const { resolution, settings, serverId } = resolved;
      const config = settings.inferenceServers[serverId];
      const keyHash =
        config === undefined || config.apiKey === ""
          ? null
          : yield* crypto.digest("SHA-256", new TextEncoder().encode(config.apiKey)).pipe(
              Effect.map((bytes) => bytesToHex(bytes).slice(0, 16)),
              Effect.orDie,
            );
      return routeKeyOf(resolution, serverId, config, keyHash);
    }),
    backgroundCredential: Effect.fn("InferenceGatewayAccess.backgroundCredential")(
      function* (instanceId, protocol) {
        return yield* credentialFor(instanceId, protocol, undefined);
      },
    ),
    instanceCredential: Effect.fn("InferenceGatewayAccess.instanceCredential")(
      function* (instanceId, protocol) {
        return yield* credentialFor(instanceId, protocol, instanceId);
      },
    ),
    attributeSessions: credentials.attributeHarnessSessions,
  });
});

const HARNESS_PROTOCOLS: ReadonlyArray<InferenceApiProtocol> = ["chat-completions", "responses"];

export const layer = Layer.effect(InferenceGateway.InferenceGatewayAccess, make);

/**
 * Harnesses list a managed server's models only after discovery runs with its gateway, so a linked
 * instance re-discovers when what its server offers through the gateway changes.
 */
export const layerRefreshLinkedInstances = Layer.effectDiscard(
  Effect.gen(function* () {
    const settingsService = yield* Settings.ServerSettingsService;
    const registry = yield* InferenceServerRegistry.InferenceServerRegistry;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    let previous = new Map<string, string>();
    yield* registry.streamChanges.pipe(
      Stream.mapEffect((snapshots) =>
        settingsService.getSettings.pipe(
          Effect.map((settings) => {
            const offers = new Map(
              snapshots.map((snapshot) => [
                snapshot.id as string,
                JSON.stringify(
                  HARNESS_PROTOCOLS.map((protocol) =>
                    resolveManagedServer(settings, snapshots, snapshot.id, protocol),
                  ),
                ),
              ]),
            );
            const changed = new Set(
              [...offers.keys(), ...previous.keys()].filter(
                (id) => (offers.get(id) ?? "null") !== (previous.get(id) ?? "null"),
              ),
            );
            previous = offers;
            return Object.entries(settings.providerInstances).flatMap(([instanceId, config]) =>
              config.inferenceServerId !== undefined && changed.has(config.inferenceServerId)
                ? [instanceId as ProviderInstanceId]
                : [],
            );
          }),
          Effect.orElseSucceed((): ReadonlyArray<ProviderInstanceId> => []),
        ),
      ),
      Stream.runForEach((linked) =>
        Effect.forEach(
          linked,
          (instanceId) =>
            instances.getInstance(instanceId).pipe(
              Effect.flatMap((instance) =>
                instance === undefined ? Effect.void : instance.snapshot.refresh,
              ),
              Effect.ignoreCause({ log: true }),
            ),
          { discard: true },
        ),
      ),
      Effect.forkScoped,
    );
  }),
);
