import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as InferenceGateway from "@t3tools/provider-core/server/inferenceGateway";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import {
  makeOpenCodeGatewaySource,
  OPENCODE_GATEWAY_TOKEN_ENV,
  openCodeGatewayStatusNote,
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
      "t3-rtx": {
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
    "t3-rtx offers 2 models through Alstead Workshop's gateway.",
  );
  expect(
    openCodeGatewayStatusNote({ managed: false, reason: "Model server rtx is off." }, false),
  ).toBe("Model server rtx is off. OpenCode runs on its own configuration.");
  expect(openCodeGatewayStatusNote({ managed: true, server }, true)).toContain(
    "clear the server URL",
  );
});
