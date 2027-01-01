import { it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProviderModel } from "@alstead/contracts";
import * as InferenceGateway from "@alstead/provider-core/server/inferenceGateway";
import type { McpProviderSessionConfig } from "@alstead/provider-core/server/mcpSession";
import { createModelCapabilities } from "@alstead/shared/model";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import {
  filterOpenCodeGatewayModels,
  makeOpenCodeGatewaySource,
  OPENCODE_GATEWAY_TOKEN_ENV,
  openCodeGatewayStatusNote,
  openCodeOutputLimit,
  withOpenCodeGateway,
} from "./gateway.ts";

const server: InferenceGateway.ManagedInferenceServer = {
  serverId: "rtx",
  displayName: "rtx",
  models: [
    {
      id: "GLM-5.3-Flash",
      contextWindow: 813056,
      maxOutputTokens: 32768,
      reasoningEfforts: ["high"],
    },
    { id: "tiny" },
  ],
};
const credential = { serverId: "rtx", baseUrl: "http://t3/inference/rtx/v1", token: "secret" };
const instanceId = ProviderInstanceId.make("opencode_local");

it("adds the managed provider to the user's config overlay without writing the token into it", () => {
  const environment = withOpenCodeGateway(
    {
      PATH: "/bin",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: "local/glm",
        provider: { local: { npm: "@ai-sdk/openai-compatible" } },
      }),
    },
    { server, credential },
  );
  expect(environment.PATH).toBe("/bin");
  expect(environment[OPENCODE_GATEWAY_TOKEN_ENV]).toBe("secret");
  expect(environment.OPENCODE_CONFIG_CONTENT).not.toContain("secret");
  expect(JSON.parse(environment.OPENCODE_CONFIG_CONTENT!)).toEqual({
    model: "local/glm",
    provider: {
      local: { npm: "@ai-sdk/openai-compatible" },
      "alstead-rtx": {
        npm: "@ai-sdk/openai-compatible",
        name: "rtx (Alstead Workshop)",
        options: {
          baseURL: "http://t3/inference/rtx/v1",
          apiKey: `{env:${OPENCODE_GATEWAY_TOKEN_ENV}}`,
        },
        models: {
          "GLM-5.3-Flash": {
            name: "GLM-5.3-Flash",
            reasoning: true,
            limit: { context: 813056, output: 32768 },
          },
          tiny: { name: "tiny" },
        },
      },
    },
  });

  // An overlay that isn't plain JSON stays the user's.
  const unparseable = { OPENCODE_CONFIG_CONTENT: "{ // jsonc" };
  expect(withOpenCodeGateway(unparseable, { server, credential })).toBe(unparseable);
});

it("caps default and oversized output limits so Ollama models never trigger an infinite compaction loop (P0-4)", () => {
  const ollamaServer: InferenceGateway.ManagedInferenceServer = {
    serverId: "ollama",
    displayName: "Ollama",
    models: [
      { id: "qwen3.5:9b", contextWindow: 32768 },
      { id: "qwen3-coder:30b", contextWindow: 32768, maxOutputTokens: 32768 },
      { id: "oversized:latest", contextWindow: 32768, maxOutputTokens: 65536 },
      { id: "medium:latest", contextWindow: 16384 },
      { id: "small:latest", contextWindow: 4096 },
      { id: "large:latest", contextWindow: 131072 },
    ],
  };
  const env = withOpenCodeGateway(
    {},
    {
      server: ollamaServer,
      credential: { serverId: "ollama", baseUrl: "http://t3/inference/ollama/v1", token: "tok" },
    },
  );
  const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as {
    provider: {
      "alstead-ollama": { models: Record<string, { limit?: { context: number; output: number } }> };
    };
  };
  const models = parsed.provider["alstead-ollama"].models;

  expect(models["qwen3.5:9b"]?.limit).toEqual({ context: 32768, output: 8192 });
  expect(32768 - models["qwen3.5:9b"]!.limit!.output).toBeGreaterThanOrEqual(24576);
  expect(models["qwen3-coder:30b"]?.limit).toEqual({ context: 32768, output: 8192 });
  expect(models["oversized:latest"]?.limit).toEqual({ context: 32768, output: 8192 });
  expect(models["medium:latest"]?.limit).toEqual({ context: 16384, output: 4096 });
  expect(models["small:latest"]?.limit).toEqual({ context: 4096, output: 1024 });
  expect(models["large:latest"]?.limit).toEqual({ context: 131072, output: 8192 });
  expect(openCodeOutputLimit(1024, undefined)).toBe(512);
});

it("advertises image modalities and attachment support for vision-capable local models", () => {
  const visionServer: InferenceGateway.ManagedInferenceServer = {
    serverId: "ollama",
    displayName: "Ollama",
    models: [
      { id: "qwen3-vl:8b", images: true, contextWindow: 32768 },
      { id: "gpt-oss:20b", images: false, contextWindow: 32768 },
      { id: "unknown:latest", contextWindow: 32768 },
    ],
  };
  const env = withOpenCodeGateway(
    {},
    {
      server: visionServer,
      credential: { serverId: "ollama", baseUrl: "http://t3/inference/ollama/v1", token: "tok" },
    },
  );
  const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as {
    provider: {
      "alstead-ollama": {
        models: Record<
          string,
          {
            attachment?: boolean;
            modalities?: { input: string[]; output: string[] };
          }
        >;
      };
    };
  };
  const models = parsed.provider["alstead-ollama"].models;
  expect(models["qwen3-vl:8b"]?.attachment).toBe(true);
  expect(models["qwen3-vl:8b"]?.modalities).toEqual({
    input: ["text", "image"],
    output: ["text"],
  });
  expect(models["gpt-oss:20b"]?.attachment).toBe(false);
  expect(models["gpt-oss:20b"]?.modalities).toEqual({
    input: ["text"],
    output: ["text"],
  });
  expect(models["unknown:latest"]?.attachment).toBeUndefined();
  expect(models["unknown:latest"]?.modalities).toBeUndefined();
});

const access = (resolution: InferenceGateway.ManagedServerResolution) =>
  InferenceGateway.InferenceGatewayAccess.of({
    resolve: () => Effect.succeed(resolution),
    managedServer: (_, protocol) =>
      Effect.succeed(
        resolution.managed && protocol === "chat-completions" ? resolution.server : undefined,
      ),
    routeKey: (id, protocol) =>
      Effect.succeed({ offered: JSON.stringify(resolution), pinned: `${id}:${protocol}` }),
    backgroundCredential: () => Effect.die("unused"),
    instanceCredential: (id, protocol) =>
      Effect.succeed(
        resolution.managed && protocol === "chat-completions"
          ? { server: resolution.server, credential: { ...credential, token: `held:${id}` } }
          : undefined,
      ),
    attributeSessions: () => Effect.die("unused"),
  });

it.effect("a shared process holds an instance credential; a thread's process uses its own", () =>
  Effect.gen(function* () {
    const source = yield* makeOpenCodeGatewaySource(instanceId).pipe(
      Effect.provideService(
        InferenceGateway.InferenceGatewayAccess,
        access({ managed: true, server }),
      ),
    );
    const shared = yield* Effect.scoped(source.forProcess({}));
    expect(shared[OPENCODE_GATEWAY_TOKEN_ENV]).toBe(`held:${instanceId}`);
    // The shared process restarts on what the gateway says its credential would pin.
    expect(yield* source.processKey).toEqual({
      offered: JSON.stringify({ managed: true, server }),
      pinned: `${instanceId}:chat-completions`,
    });

    const session = { inferenceGateway: credential } as McpProviderSessionConfig;
    expect((yield* source.forSession({}, session))[OPENCODE_GATEWAY_TOKEN_ENV]).toBe("secret");
    // A credential for another server (the link changed since it was minted) is not used.
    const otherServer = {
      inferenceGateway: { ...credential, serverId: "spark1" },
    } as McpProviderSessionConfig;
    expect(yield* source.forSession({}, otherServer)).toEqual({});
    expect(yield* source.forSession({ A: "1" }, undefined)).toEqual({ A: "1" });

    const unmanaged = yield* makeOpenCodeGatewaySource(instanceId).pipe(
      Effect.provideService(
        InferenceGateway.InferenceGatewayAccess,
        access({ managed: false, reason: "Model server rtx is not ready." }),
      ),
    );
    expect(yield* Effect.scoped(unmanaged.forProcess({ A: "1" }))).toEqual({ A: "1" });
    expect(yield* unmanaged.forSession({}, session)).toEqual({});

    // Without the gateway service OpenCode runs exactly as before.
    const absent = yield* makeOpenCodeGatewaySource(instanceId);
    expect(yield* absent.resolution).toBeUndefined();
    expect(yield* absent.forSession({ A: "1" }, session)).toEqual({ A: "1" });
  }),
);

it("the status says what reaches the server through the gateway, or why not", () => {
  expect(openCodeGatewayStatusNote(undefined, false)).toBeUndefined();
  expect(openCodeGatewayStatusNote({ managed: true, server }, false)).toBe(
    "alstead-rtx offers 2 models through Alstead Workshop's gateway.",
  );
  expect(
    openCodeGatewayStatusNote({ managed: false, reason: "Model server rtx is off." }, false),
  ).toBe("Model server rtx is off. OpenCode runs on its own configuration.");
  expect(
    openCodeGatewayStatusNote(
      { managed: false, reason: "Model server ollama is off.", local: true },
      false,
    ),
  ).toBe("Model server ollama is off. OpenCode waits for it instead of exposing cloud models.");
  expect(openCodeGatewayStatusNote({ managed: true, server }, true)).toContain(
    "clear the server URL",
  );
});

it("filters cloud opencode/* and opencode-go/* models out of local gateway OpenCode instances", () => {
  const model = (slug: string, name: string): ServerProviderModel => ({
    slug,
    name,
    isCustom: false,
    capabilities: createModelCapabilities({ optionDescriptors: [] }),
  });
  const catalog: ReadonlyArray<ServerProviderModel> = [
    model("alstead-ollama/qwen3-coder:30b", "qwen3-coder:30b"),
    model("alstead-ollama/gemma4:26b", "gemma4:26b"),
    model("alstead-other/llama3:8b", "llama3:8b"),
    model("opencode/big-pickle", "Big Pickle"),
    model("opencode-go/glm-5", "GLM-5"),
    model("anthropic/claude-sonnet-4-5", "Claude Sonnet 4.5"),
  ];
  const ollamaServer: InferenceGateway.ManagedInferenceServer = {
    serverId: "ollama",
    displayName: "Ollama",
    models: [{ id: "qwen3-coder:30b" }, { id: "gemma4:26b" }],
  };

  // Managed local gateway instance surfaces ONLY alstead-ollama/* models.
  const filtered = filterOpenCodeGatewayModels(
    catalog,
    { managed: true, server: ollamaServer },
    false,
  );
  expect(filtered.map((entry) => entry.slug)).toEqual([
    "alstead-ollama/qwen3-coder:30b",
    "alstead-ollama/gemma4:26b",
  ]);

  // Offline local-only instance exposes zero cloud models while waiting for its server.
  expect(
    filterOpenCodeGatewayModels(
      catalog,
      { managed: false, reason: "Model server ollama is not ready.", local: true },
      false,
    ),
  ).toEqual([]);

  // Unlinked instance retains all models (cloud + local).
  expect(filterOpenCodeGatewayModels(catalog, undefined, false)).toEqual(catalog);

  // Unmanaged non-local fallback retains catalog.
  expect(
    filterOpenCodeGatewayModels(
      catalog,
      { managed: false, reason: "Model server rtx is off." },
      false,
    ),
  ).toEqual(catalog);

  // External serverUrl does not use Workshop's gateway overlay, so catalog stays unfiltered.
  expect(
    filterOpenCodeGatewayModels(catalog, { managed: true, server: ollamaServer }, true),
  ).toEqual(catalog);
});
