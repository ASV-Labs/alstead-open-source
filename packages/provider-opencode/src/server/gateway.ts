import type { ProviderInstanceId, ServerProviderModel } from "@alstead/contracts";
import * as InferenceGateway from "@alstead/provider-core/server/inferenceGateway";
import type { McpProviderSessionConfig } from "@alstead/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

/** OpenCode reads the key through `{env:...}`, so the token never lands in its config. */
export const OPENCODE_GATEWAY_TOKEN_ENV = "ALSTEAD_GATEWAY_TOKEN";

/**
 * OpenCode's provider id for a managed server. `t3-` is an internal prefix kept from the upstream
 * fork, the same one Pi uses; users see it in the model slug (`t3-rtx/<model>`).
 */
export const openCodeGatewayProviderId = (serverId: string) => `t3-${serverId}`;

function parseConfigObject(content: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Computes OpenCode's `limit.output` without starving usable input context.
 *
 * When a local model server (such as Ollama) does not report `maxOutputTokens`, setting
 * `limit.output === limit.context` leaves OpenCode with ~0 usable input tokens and causes an
 * infinite compaction loop. Cap undefined or oversized output limits to at most 8192 tokens and
 * 1/4 of the context window (floored at 1024, clamped to half of tiny windows).
 */
export function openCodeOutputLimit(
  contextWindow: number,
  maxOutputTokens: number | undefined,
): number {
  const defaultLimit = Math.min(8192, Math.max(1024, Math.floor(contextWindow / 4)));
  const safeCap = Math.min(defaultLimit, Math.max(1, Math.floor(contextWindow / 2)));
  if (maxOutputTokens === undefined || maxOutputTokens >= contextWindow) {
    return safeCap;
  }
  return maxOutputTokens;
}

/**
 * Adds `t3-<serverId>` to the OPENCODE_CONFIG_CONTENT overlay, keeping the user's overlay. OpenCode
 * merges the overlay over its config files; 1.x and 2.x read this `provider` shape.
 */
export function withOpenCodeGateway(
  environment: NodeJS.ProcessEnv,
  gateway: InferenceGateway.ManagedServerCredential | undefined,
): NodeJS.ProcessEnv {
  if (gateway === undefined) return environment;
  const overlay = parseConfigObject(environment.OPENCODE_CONFIG_CONTENT ?? "{}");
  // An overlay that isn't plain JSON stays the user's; OpenCode then runs without the gateway.
  if (overlay === undefined) return environment;
  const { server, credential } = gateway;
  const providers =
    typeof overlay.provider === "object" && overlay.provider !== null ? overlay.provider : {};
  return {
    ...environment,
    [OPENCODE_GATEWAY_TOKEN_ENV]: credential.token,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...overlay,
      provider: {
        ...providers,
        [openCodeGatewayProviderId(server.serverId)]: {
          npm: "@ai-sdk/openai-compatible",
          name: `${server.displayName} (Alstead Workshop)`,
          options: {
            baseURL: credential.baseUrl,
            apiKey: `{env:${OPENCODE_GATEWAY_TOKEN_ENV}}`,
          },
          models: Object.fromEntries(
            server.models.map((model) => [
              model.id,
              {
                name: model.id,
                ...(model.images === true
                  ? {
                      attachment: true,
                      modalities: { input: ["text", "image"], output: ["text"] },
                    }
                  : model.images === false
                    ? {
                        attachment: false,
                        modalities: { input: ["text"], output: ["text"] },
                      }
                    : {}),
                ...(model.reasoningEfforts === undefined || model.reasoningEfforts.length === 0
                  ? {}
                  : { reasoning: true }),
                ...(model.contextWindow === undefined
                  ? {}
                  : {
                      limit: {
                        context: model.contextWindow,
                        output: openCodeOutputLimit(model.contextWindow, model.maxOutputTokens),
                      },
                    }),
              },
            ]),
          ),
        },
      },
    }),
  };
}

export interface OpenCodeGatewaySource {
  /** Undefined when the instance is not linked to a model server. */
  readonly resolution: Effect.Effect<InferenceGateway.ManagedServerResolution | undefined>;
  /**
   * For an OpenCode server process Workshop starts and shares between threads: one credential per
   * process, held by the instance and revoked when the process scope closes. The gateway names a
   * request's thread from the session id OpenCode 2 sends, which the adapter maps.
   */
  readonly forProcess: (
    environment: NodeJS.ProcessEnv,
  ) => Effect.Effect<NodeJS.ProcessEnv, never, Scope.Scope>;
  /**
   * When the shared process restarts: an idle one when what the gateway offers changes, and a
   * busy one too when the settings its credential pins change ({@link InferenceGateway.InferenceRouteKey}).
   */
  readonly processKey: Effect.Effect<InferenceGateway.InferenceRouteKey>;
  /** A process serving one thread uses the credential minted with that thread's MCP session. */
  readonly forSession: (
    environment: NodeJS.ProcessEnv,
    mcpSession: McpProviderSessionConfig | undefined,
  ) => Effect.Effect<NodeJS.ProcessEnv>;
}

export const unmanagedOpenCodeGatewaySource: OpenCodeGatewaySource = {
  resolution: Effect.undefined,
  forProcess: Effect.succeed,
  processKey: Effect.succeed({ offered: "", pinned: "" }),
  forSession: Effect.succeed,
};

/** Without the gateway access service (tests, other hosts) OpenCode runs as before. */
export const makeOpenCodeGatewaySource = Effect.fn("makeOpenCodeGatewaySource")(function* (
  instanceId: ProviderInstanceId,
) {
  const access = yield* Effect.serviceOption(InferenceGateway.InferenceGatewayAccess);
  if (Option.isNone(access)) return unmanagedOpenCodeGatewaySource;
  const gateway = access.value;
  return {
    resolution: gateway.resolve(instanceId, "chat-completions"),
    processKey: gateway.routeKey(instanceId, "chat-completions"),
    forProcess: (environment) =>
      gateway
        .instanceCredential(instanceId, "chat-completions")
        .pipe(Effect.map((held) => withOpenCodeGateway(environment, held))),
    forSession: Effect.fn("OpenCodeGateway.forSession")(function* (environment, mcpSession) {
      const credential = mcpSession?.inferenceGateway;
      if (credential === undefined) return environment;
      const server = yield* gateway.managedServer(instanceId, "chat-completions");
      return server?.serverId === credential.serverId
        ? withOpenCodeGateway(environment, { server, credential })
        : environment;
    }),
  } satisfies OpenCodeGatewaySource;
});

/**
 * Restricts a gateway-linked OpenCode instance's surfaced model catalog to its managed local
 * provider (`t3-<serverId>/*`). Prevents cloud `opencode/*`, `opencode-go/*`, or other upstream
 * provider models from leaking into a local-only OpenCode instance.
 */
export function filterOpenCodeGatewayModels(
  models: ReadonlyArray<ServerProviderModel>,
  resolution: InferenceGateway.ManagedServerResolution | undefined,
  externalServer: boolean,
): ReadonlyArray<ServerProviderModel> {
  if (resolution === undefined || externalServer) return models;
  if (!resolution.managed) {
    return resolution.local ? [] : models;
  }
  const gatewayPrefix = `${openCodeGatewayProviderId(resolution.server.serverId)}/`;
  return models.filter((model) => model.slug.startsWith(gatewayPrefix));
}

/** The status line for a linked instance: what reaches its server through the gateway, or why not. */
export function openCodeGatewayStatusNote(
  resolution: InferenceGateway.ManagedServerResolution | undefined,
  externalServer: boolean,
): string | undefined {
  if (resolution === undefined) return undefined;
  if (externalServer) {
    return "Alstead Workshop links a model server only to OpenCode servers it starts; clear the server URL to use it.";
  }
  if (!resolution.managed) {
    return resolution.local
      ? `${resolution.reason} OpenCode waits for it instead of exposing cloud models.`
      : `${resolution.reason} OpenCode runs on its own configuration.`;
  }
  const { serverId, models } = resolution.server;
  return `${openCodeGatewayProviderId(serverId)} offers ${models.length} model${models.length === 1 ? "" : "s"} through Alstead Workshop's gateway.`;
}
