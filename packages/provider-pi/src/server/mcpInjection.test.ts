import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  ALSTEAD_GATEWAY_MODELS_ENV,
  ALSTEAD_GATEWAY_PROVIDER_ENV,
  ALSTEAD_GATEWAY_TOKEN_ENV,
  ALSTEAD_GATEWAY_URL_ENV,
} from "./gatewayExtensionSource.ts";
import {
  PI_T3_MCP_EXTENSION_FILENAME,
  T3_MCP_BEARER_ENV,
  ALSTEAD_MCP_URL_ENV,
  T3_PI_RUNTIME_MODE_ENV,
  ALSTEAD_PI_TOOL_PROFILE_ENV,
  ALSTEAD_PI_MCP_EXTENSION_PATH_ENV,
} from "./mcpExtensionSource.ts";
import {
  buildPiRpcLaunch,
  materializePiT3McpExtension,
  resolvePiLaunchArgs,
} from "./mcpInjection.ts";

const threadId = ThreadId.make("thread-pi-t3-mcp");

const mcpSession = {
  environmentId: EnvironmentId.make("environment-pi-t3-mcp"),
  threadId,
  providerSessionId: "mcp-session-pi",
  providerInstanceId: ProviderInstanceId.make("pi"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-pi-token",
  browserToolsAvailable: true,
};

const gateway = {
  server: {
    serverId: "rtx",
    displayName: "rtx",
    models: [
      {
        id: "GLM-5.3-Flash",
        contextWindow: 813056,
        reasoningEfforts: ["max", "high", "low"],
        images: true,
      },
      { id: "plain", images: false },
      // Nobody checked: Pi sends images, so a text-only server refuses them visibly.
      { id: "unchecked" },
    ],
  },
  credential: {
    serverId: "rtx",
    baseUrl: "http://127.0.0.1:43123/inference/rtx/v1",
    token: "gateway-secret",
  },
};

describe("pi inference gateway provider", () => {
  it("hands a managed server's gateway to Pi through the environment only", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [],
      environment: {},
      mcpSession,
      extensionPath: "/tmp/cache/pi-alstead-mcp-extension.ts",
      gateway,
    });
    assert.notInclude(launch.args.join(" "), "gateway-secret");
    assert.equal(launch.env[ALSTEAD_GATEWAY_URL_ENV], "http://127.0.0.1:43123/inference/rtx/v1");
    assert.equal(launch.env[ALSTEAD_GATEWAY_TOKEN_ENV], "gateway-secret");
    assert.equal(launch.env[ALSTEAD_GATEWAY_PROVIDER_ENV], "alstead-rtx");
    assert.deepEqual(JSON.parse(launch.env[ALSTEAD_GATEWAY_MODELS_ENV]!), [
      {
        id: "GLM-5.3-Flash",
        name: "GLM-5.3-Flash (rtx)",
        reasoning: true,
        thinkingLevelMap: {
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          xhigh: null,
          max: "max",
        },
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 813056,
        maxTokens: 16384,
      },
      {
        id: "plain",
        name: "plain (rtx)",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 16384,
      },
      {
        id: "unchecked",
        name: "unchecked (rtx)",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 16384,
      },
    ]);
  });

  it("loads only the gateway extension for background processes and drops stale credentials", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: ["--extension", "/home/user/.pi/agent/extensions/demo.ts"],
      environment: { [ALSTEAD_GATEWAY_TOKEN_ENV]: "inherited" },
      mcpSession: undefined,
      extensionPath: undefined,
      gatewayExtensionPath: "/tmp/cache/pi-alstead-gateway-extension.ts",
      gateway,
      ephemeral: true,
      disableExtensions: true,
      disableTools: true,
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--no-tools",
      "--extension",
      "/tmp/cache/pi-alstead-gateway-extension.ts",
    ]);
    assert.equal(launch.env[ALSTEAD_GATEWAY_TOKEN_ENV], "gateway-secret");

    const unmanaged = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        [ALSTEAD_GATEWAY_TOKEN_ENV]: "inherited",
        [ALSTEAD_GATEWAY_URL_ENV]: "http://x",
      },
      mcpSession: undefined,
      extensionPath: undefined,
      gatewayExtensionPath: "/tmp/cache/pi-alstead-gateway-extension.ts",
      ephemeral: true,
    });
    assert.deepEqual(unmanaged.args, ["--mode", "rpc", "--no-session"]);
    assert.isUndefined(unmanaged.env[ALSTEAD_GATEWAY_TOKEN_ENV]);
    assert.isUndefined(unmanaged.env[ALSTEAD_GATEWAY_URL_ENV]);
  });
});

describe("pi Workshop MCP injection", () => {
  it("always adds the permission bridge and configures MCP when available", () => {
    const resolvedArgs = resolvePiLaunchArgs(
      "--extension=/home/user/.pi/agent/extensions/demo.ts --session-dir=/tmp/pi-sessions --provider=anthropic --model=claude-sonnet --tools='' --name=-review --extension-flag=kept",
    );
    assert.isTrue(resolvedArgs.ok);
    if (!resolvedArgs.ok) return;
    const launch = buildPiRpcLaunch({
      launchArgs: resolvedArgs.args,
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-alstead-mcp-extension.ts",
      runtimeMode: "approval-required",
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--extension",
      "/home/user/.pi/agent/extensions/demo.ts",
      "--session-dir",
      "/tmp/pi-sessions",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet",
      "--tools",
      "",
      "--name",
      "-review",
      "--extension-flag=kept",
      "--extension",
      "/tmp/cache/pi-alstead-mcp-extension.ts",
    ]);
    assert.notInclude(launch.args, "--no-extensions");
    assert.equal(launch.env[ALSTEAD_MCP_URL_ENV], "http://127.0.0.1:43123/mcp");
    assert.equal(launch.env[T3_MCP_BEARER_ENV], "secret-pi-token");
    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
    assert.equal(
      launch.env[ALSTEAD_PI_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/pi-alstead-mcp-extension.ts",
    );
    assert.isUndefined(launch.env[ALSTEAD_PI_TOOL_PROFILE_ENV]);
    const lean = buildPiRpcLaunch({
      launchArgs: [],
      environment: {},
      mcpSession: { ...mcpSession, toolProfile: "lean" },
      extensionPath: "/tmp/cache/pi-alstead-mcp-extension.ts",
    });
    assert.equal(lean.env[ALSTEAD_PI_TOOL_PROFILE_ENV], "lean");

    const permissionOnly = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        [ALSTEAD_MCP_URL_ENV]: "http://127.0.0.1:9999/stale",
        [T3_MCP_BEARER_ENV]: "stale-token",
        [ALSTEAD_PI_MCP_EXTENSION_PATH_ENV]: "/stale/extension.ts",
        [ALSTEAD_PI_TOOL_PROFILE_ENV]: "lean",
      },
      mcpSession: undefined,
      extensionPath: "/tmp/cache/pi-alstead-mcp-extension.ts",
      runtimeMode: "auto-accept-edits",
    });
    assert.deepEqual(permissionOnly.args, [
      "--mode",
      "rpc",
      "--extension",
      "/tmp/cache/pi-alstead-mcp-extension.ts",
    ]);
    assert.isFalse(permissionOnly.hasT3Mcp);
    assert.isUndefined(permissionOnly.env[ALSTEAD_MCP_URL_ENV]);
    assert.isUndefined(permissionOnly.env[T3_MCP_BEARER_ENV]);
    assert.isUndefined(permissionOnly.env[ALSTEAD_PI_TOOL_PROFILE_ENV]);
    assert.equal(permissionOnly.env[T3_PI_RUNTIME_MODE_ENV], "auto-accept-edits");
    assert.equal(
      permissionOnly.env[ALSTEAD_PI_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/pi-alstead-mcp-extension.ts",
    );
  });

  it("falls back to Pi's first supported mode for legacy auto threads", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [],
      environment: {},
      mcpSession: undefined,
      extensionPath: "/tmp/cache/pi-alstead-mcp-extension.ts",
      runtimeMode: "auto",
    });

    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
  });

  it("forces tools and user extensions off for unattended text generation", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [
        "--tools",
        "read,write",
        "--extension",
        "/home/user/.pi/agent/extensions/demo.ts",
        "--extension=./second.ts",
        "--provider",
        "anthropic",
      ],
      environment: {},
      mcpSession,
      extensionPath: "/tmp/cache/pi-alstead-mcp-extension.ts",
      ephemeral: true,
      disableExtensions: true,
      disableTools: true,
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--no-session",
      "--provider",
      "anthropic",
      "--no-extensions",
      "--no-tools",
    ]);
    assert.isFalse(launch.hasT3Mcp);
    assert.deepInclude(resolvePiLaunchArgs("--mode text"), {
      ok: false,
      message:
        "Pi launch argument '--mode' is controlled by Alstead Workshop and cannot be overridden.",
    });
    assert.deepInclude(resolvePiLaunchArgs("--session old.jsonl"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("prompt pi immediately"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("--plan @instructions.md"), { ok: false });
  });

  it("rejects --provider without --model, which Pi 1.0 refuses at startup", () => {
    const rejection = {
      ok: false,
      message: "Pi launch argument '--provider' requires '--model'.",
    };
    assert.deepInclude(resolvePiLaunchArgs("--provider openrouter"), rejection);
    assert.deepInclude(resolvePiLaunchArgs("--provider=openrouter --models gpt-6"), rejection);
    assert.isTrue(resolvePiLaunchArgs("--provider openrouter --model=deepseek/v4").ok);
    assert.isTrue(resolvePiLaunchArgs("--model deepseek/v4").ok);
  });

  it.effect("materializes the MCP bridge with namespaced tool registration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-extensions-" });
      const mcpDest = yield* materializePiT3McpExtension(cacheDir);
      assert.isTrue(mcpDest.endsWith(PI_T3_MCP_EXTENSION_FILENAME));
      const mcpSource = yield* fs.readFileString(mcpDest);
      assert.include(mcpSource, "export default async function t3McpExtension");
      assert.include(mcpSource, "before_agent_start");
      assert.include(mcpSource, 'pi.on("tool_call"');
      assert.include(mcpSource, "Allow ${event.toolName}?");
      assert.include(mcpSource, '"mcp-protocol-version"');
      assert.include(mcpSource, '"tools/call"');
      assert.include(mcpSource, "mcp__alstead__");
      assert.include(mcpSource, "mcp__alstead__");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
