import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProviderModel } from "@alstead/contracts";
import * as InferenceGateway from "@alstead/provider-core/server/inferenceGateway";
import type { McpProviderSessionConfig } from "@alstead/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import {
  CODEX_COMPACT_LOCAL_BASE_INSTRUCTIONS,
  CODEX_GATEWAY_TOKEN_ENV,
  codexGatewayLaunch,
  codexModelCatalog,
  makeCodexGatewaySource,
  withCodexGatewayStatus,
} from "./codexGateway.ts";

const server: InferenceGateway.ManagedInferenceServer = {
  serverId: "rtx",
  displayName: "rtx",
  models: [
    {
      id: "GLM-5.3-Flash",
      contextWindow: 813056,
      maxOutputTokens: 131072,
      reasoningEfforts: ["max", "high", "turbo", "low"],
    },
    { id: "tiny", contextWindow: 32768 },
  ],
};
const credential = { serverId: "rtx", baseUrl: "http://t3/inference/rtx/v1", token: "secret" };
type Session = McpProviderSessionConfig;

it("points Codex at the gateway's Responses route with the token only in its environment", () => {
  const launch = codexGatewayLaunch({ server, credential });
  expect(launch).toEqual({
    args: [
      "-c",
      'model_providers.alstead-rtx={name="rtx (Alstead Workshop)",base_url="http://t3/inference/rtx/v1",wire_api="responses",env_key="ALSTEAD_GATEWAY_TOKEN"}',
      "-c",
      'model_provider="alstead-rtx"',
      "-c",
      "features.multi_agent=false",
      "-c",
      'web_search="disabled"',
      "-c",
      "features.apps=false",
      "-c",
      "features.browser_use=false",
      "-c",
      "features.computer_use=false",
      "-c",
      "mcp_servers={}",
      "-c",
      "project_doc_max_bytes=8192",
      "-c",
      "model_auto_compact_token_limit=24576",
      "-c",
      "model_context_window=32768",
    ],
    environment: { [CODEX_GATEWAY_TOKEN_ENV]: "secret" },
  });
  expect(launch.args.join(" ")).not.toContain("secret");
  // Large-context servers (> 65,536) do not force compact local overrides.
  const largeOnly = codexGatewayLaunch({
    server: { ...server, models: [server.models[0]!] },
    credential,
  });
  expect(largeOnly.args).not.toContain("mcp_servers={}");
  expect(largeOnly.args).not.toContain("features.apps=false");
  expect(largeOnly.args.slice(-2)).toEqual(["-c", "model_context_window=813056"]);

  const unsized = codexGatewayLaunch({
    server: { ...server, models: [{ id: "tiny" }] },
    credential,
  });
  expect(unsized.args.some((arg) => arg.startsWith("model_context_window"))).toBe(false);
  const catalogued = codexGatewayLaunch({ server, credential }, "/cache/rtx.json");
  expect(catalogued.args.slice(-2)).toEqual(["-c", 'model_catalog_json="/cache/rtx.json"']);
  expect(catalogued.args.some((arg) => arg.startsWith("model_context_window"))).toBe(false);
});

it("a catalog gives each served model its own window, compact instructions for <=64K models, and only the efforts Codex knows", () => {
  const [glm, tiny] = codexModelCatalog(server).models;
  expect(glm).toMatchObject({
    slug: "GLM-5.3-Flash",
    context_window: 813056,
    supported_reasoning_levels: [
      { effort: "max", description: "max" },
      { effort: "high", description: "high" },
      { effort: "low", description: "low" },
    ],
    truncation_policy: { mode: "bytes", limit: 10_000 },
    input_modalities: ["text"],
    experimental_supported_tools: [],
  });
  expect(glm?.base_instructions.length).toBeGreaterThan(1_000);
  expect(tiny).toMatchObject({
    context_window: 32768,
    supported_reasoning_levels: [],
    base_instructions: CODEX_COMPACT_LOCAL_BASE_INSTRUCTIONS,
    truncation_policy: { mode: "bytes", limit: 4_000 },
  });
  expect(tiny!.base_instructions.length).toBeLessThan(1_000);
});

it.effect("a session gets the catalog only from a Codex that reads it, and never fails on it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const access = InferenceGateway.InferenceGatewayAccess.of({
      resolve: () => Effect.succeed({ managed: true, server }),
      managedServer: () => Effect.succeed(server),
      routeKey: () => Effect.die("unused"),
      backgroundCredential: () => Effect.die("unused"),
      instanceCredential: () => Effect.die("unused"),
      attributeSessions: () => Effect.die("unused"),
    });
    const launchWith = (version: string | undefined, catalogDirectory = directory) =>
      makeCodexGatewaySource(ProviderInstanceId.make("codex_local"), {
        directory: catalogDirectory,
        codexVersion: Effect.succeed(version),
      }).pipe(
        Effect.flatMap((source) =>
          source.forSession({ inferenceGateway: credential } as McpProviderSessionConfig),
        ),
        Effect.provideService(InferenceGateway.InferenceGatewayAccess, access),
        Effect.map((launch) => launch?.args.at(-1)),
      );

    const catalogArg = yield* launchWith("0.167.0");
    const catalogPath = JSON.parse(catalogArg!.slice("model_catalog_json=".length)) as string;
    expect(path.dirname(catalogPath)).toBe(directory);
    expect(JSON.parse(yield* fileSystem.readFileString(catalogPath))).toEqual(
      codexModelCatalog(server),
    );
    // Content-addressed: the same catalog is reused, and no staging file is left behind.
    expect(yield* launchWith("0.167.0")).toBe(catalogArg);
    expect(yield* fileSystem.readDirectory(directory)).toEqual([path.basename(catalogPath)]);

    expect(yield* launchWith("0.165.2")).toBe("model_context_window=32768");
    expect(yield* launchWith(undefined)).toBe("model_context_window=32768");
    const notADirectory = path.join(directory, path.basename(catalogPath));
    expect(yield* launchWith("0.167.0", notADirectory)).toBe("model_context_window=32768");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const sourceFor = (resolution: InferenceGateway.ManagedServerResolution) =>
  makeCodexGatewaySource(ProviderInstanceId.make("codex_local")).pipe(
    Effect.provideService(
      InferenceGateway.InferenceGatewayAccess,
      InferenceGateway.InferenceGatewayAccess.of({
        resolve: () => Effect.succeed(resolution),
        managedServer: (_, protocol) =>
          Effect.succeed(
            resolution.managed && protocol === "responses" ? resolution.server : undefined,
          ),
        routeKey: () => Effect.die("unused"),
        backgroundCredential: (_, protocol) =>
          Effect.succeed(
            resolution.managed && protocol === "responses"
              ? { server: resolution.server, credential: { ...credential, token: "background" } }
              : undefined,
          ),
        instanceCredential: () => Effect.die("unused"),
        attributeSessions: () => Effect.die("unused"),
      }),
    ),
  );

it.effect("a session launches through the gateway only with its own credential", () =>
  Effect.gen(function* () {
    const session = { inferenceGateway: credential } as Session;
    const managed = yield* sourceFor({ managed: true, server });
    expect((yield* managed.forSession(session))?.environment).toEqual({
      [CODEX_GATEWAY_TOKEN_ENV]: "secret",
    });
    expect(yield* managed.forSession(undefined)).toBeUndefined();
    // A credential minted for another server is never pointed at this one.
    expect(
      yield* managed.forSession({
        inferenceGateway: { ...credential, serverId: "spark1" },
      } as Session),
    ).toBeUndefined();
    expect((yield* Effect.scoped(managed.forBackground))?.environment).toEqual({
      [CODEX_GATEWAY_TOKEN_ENV]: "background",
    });

    // Without its credential a session for a managed server never falls back to the sign-in.
    expect(yield* managed.waitReason).toMatch(/does not run on its own sign-in/);

    const noResponses = yield* sourceFor({ managed: false, reason: "No Responses API." });
    expect(yield* noResponses.forSession(session)).toBeUndefined();
    expect(yield* Effect.scoped(noResponses.forBackground)).toBeUndefined();
    expect(yield* noResponses.waitReason).toBeUndefined();
    const down = yield* sourceFor({ managed: false, reason: "Server down.", local: true });
    expect(yield* down.waitReason).toMatch(/^Server down\. .*instead of using the cloud\.$/);

    // Without the gateway service Codex runs as before.
    const absent = yield* makeCodexGatewaySource(ProviderInstanceId.make("codex"));
    expect(yield* absent.resolution).toBeUndefined();
    expect(yield* absent.forSession(session)).toBeUndefined();
  }),
);

it("a managed status offers the server's models; an unmanaged one says why", () => {
  const draft = { enabled: true, message: "Signed in.", models: [] as ServerProviderModel[] };
  const managed = withCodexGatewayStatus(draft, { managed: true, server });
  expect(managed.message).toMatch(/^Experimental: /);
  expect(managed.models.map((model) => [model.slug, model.isDefault])).toEqual([
    ["GLM-5.3-Flash", true],
    ["tiny", undefined],
  ]);
  // Reasoning models expose reasoningEffort descriptors so QUICK | THINK | DEEP pills work.
  expect(managed.models[0]?.capabilities?.optionDescriptors).toEqual([
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      currentValue: "max",
      options: [
        { id: "max", label: "Max", isDefault: true },
        { id: "high", label: "High" },
        { id: "low", label: "Low" },
      ],
    },
  ]);
  expect(managed.models[1]?.capabilities?.optionDescriptors).toEqual([]);
  expect(
    withCodexGatewayStatus(draft, { managed: false, reason: "No Responses API." }).message,
  ).toBe("Signed in. No Responses API. Codex runs on its own sign-in.");
  const cloudModels = { ...draft, models: managed.models };
  const waiting = withCodexGatewayStatus(cloudModels, {
    managed: false,
    reason: "Model server rtx is not ready.",
    local: true,
  });
  expect(waiting.message).toBe(
    "Signed in. Model server rtx is not ready. Codex waits for it instead of running in the cloud.",
  );
  expect(waiting.models).toEqual([]);
  expect(withCodexGatewayStatus(draft, undefined)).toBe(draft);
  expect(withCodexGatewayStatus({ ...draft, enabled: false }, { managed: true, server })).toEqual({
    ...draft,
    enabled: false,
  });
});
