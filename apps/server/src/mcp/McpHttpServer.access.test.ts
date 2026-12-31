import * as AgentBoardService from "../agentBoard/AgentBoardService.ts";
import * as CoworkService from "../cowork/CoworkService.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@alstead/contracts";
import { LEAN_MCP_TOOL_NAMES } from "@alstead/provider-core/server/mcpToolProfile";
import {
  t3AcpPromptWithInstructions,
  t3OrchestrationPromptForFirstRun,
  t3OrchestrationSystemPrompt,
} from "@alstead/provider-core/server/orchestrationInstructions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import { FetchHttpClient, HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as HaloService from "../halo/HaloService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { buildCodexAdditionalContext } from "../provider/CodexDeveloperInstructions.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";

// What `/mcp` offers each kind of session, against the production registry.

const environmentId = EnvironmentId.make("environment-mcp-access");

const threadScope = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `provider:${capabilities.join(",")}`,
  thread: {
    threadId: ThreadId.make("thread-mcp-access"),
    providerSessionId: "provider-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 0,
});

/** What `McpOAuth` grants an agent signed in from outside Haven. */
const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${access}`,
  thread: undefined,
  client: { sessionId: access, label: "Claude Code", access },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
});

// Provider tokens have no dot; client session tokens do.
const sessions = {
  threadWithBrowserAndDevices: {
    token: "threadWithBrowserAndDevices",
    scope: threadScope(["orchestration", "worktree", "pull-requests", "preview", "device"]),
  },
  threadWithoutBrowserOrDevices: {
    token: "threadWithoutBrowserOrDevices",
    scope: threadScope(["orchestration", "worktree", "pull-requests"]),
  },
  // Holds every capability, so only its profile narrows what it is listed.
  leanThread: {
    token: "leanThread",
    scope: {
      ...threadScope(["orchestration", "worktree", "pull-requests", "preview", "device"]),
      requestNamespace: "provider:lean",
      toolProfile: "lean" as const,
    },
  },
  // As ProviderSessionManager issues it: lean withholds the preview and device capabilities.
  leanThreadAsIssued: {
    token: "leanThreadAsIssued",
    scope: {
      ...threadScope(["orchestration", "worktree", "pull-requests"]),
      requestNamespace: "provider:lean-as-issued",
      toolProfile: "lean" as const,
    },
  },
  readOnlyClient: { token: "read-only.client", scope: clientScope("read-only") },
  supervisedClient: { token: "approval-required.client", scope: clientScope("approval-required") },
  autoClient: { token: "auto.client", scope: clientScope("auto") },
  fullAccessClient: { token: "full-access.client", scope: clientScope("full-access") },
};
const scopeFor = (token: string) =>
  Object.values(sessions).find((session) => session.token === token)?.scope;

/** Reads only: what a read-only agent outside Haven needs to observe the environment. */
const readTools = [
  "ask_coworker_agent",
  "list_scheduled_tasks",
  "list_thread_pull_requests",
  "orchestrator_capabilities",
  "read_pull_request_guide",
  "alstead_environment_read",
  "alstead_pending_request_list",
  "alstead_pending_request_read",
  "alstead_project_list",
  "alstead_project_read",
  "alstead_queue_list",
  "alstead_queue_read",
  "alstead_thread_configuration",
  "alstead_thread_list",
  "alstead_thread_read",
  "alstead_thread_search",
  "alstead_thread_transfers",
  "alstead_thread_wait",
  "alstead_worktree_list",
];

/** Projects, environment settings, and running scheduled tasks need full access. */
const environmentTools = [
  "run_scheduled_task_now",
  "alstead_environment_preferences_update",
  "alstead_project_clone",
  "alstead_project_create",
  "alstead_project_delete",
  "alstead_project_update",
];

const isBrowserOrDeviceTool = (name: string) =>
  name.startsWith("preview_") || name.startsWith("alstead_preview_") || name.startsWith("device_");

const isHaloTool = (name: string) => name.startsWith("halo_");

/** Tools that read or act as the calling Haven thread, beyond its browser and devices. */
const callerThreadTools = [
  "board_assign_card",
  "board_file_card",
  "board_read",
  "create_threads",
  "delegate_task",
  "html_preview",
  "html_render",
  "request_secret",
  "alstead_worktree_handoff",
  "alstead_worktree_status",
  "task_cancel",
  "task_status",
];

const layerStubServices = Layer.mergeAll(
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(HaloService.HaloService)({ isArmedForProfile: () => false }),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(AgentBoardService.AgentBoardService)({}),
  Layer.mock(CoworkService.CoworkService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  ServerSettings.layerTest({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
);

const decodeInitialize = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({
        serverInfo: Schema.Struct({ name: Schema.String }),
        instructions: Schema.optional(Schema.String),
      }),
    }),
  ),
);
const decodeToolsList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
    }),
  ),
);

/** The production `/mcp` server, and the registry it serves. */
const serveMcp = Effect.gen(function* () {
  const registered = yield* Deferred.make<McpServer.McpServer["Service"]>();
  const routes = Layer.effectDiscard(
    McpServer.McpServer.pipe(Effect.flatMap((server) => Deferred.succeed(registered, server))),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layer),
    Layer.provide(
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({
        resolve: (token) =>
          Effect.succeed(
            scopeFor(token)?.thread === undefined
              ? undefined
              : (scopeFor(token) as McpInvocationContext.McpThreadInvocationScope),
          ),
      }),
    ),
    Layer.provide(
      Layer.succeed(McpHttpServer.McpClientAuthenticator, {
        authenticate: (request) =>
          Effect.succeed(scopeFor(request.headers.authorization?.slice("Bearer ".length) ?? "")),
      }),
    ),
  );
  yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(PreviewAutomationBroker.layer),
    Layer.provide(PreviewBrowser.layer),
    Layer.provide(layerStubServices),
    Layer.build,
  );
  const server = yield* Deferred.await(registered);
  return { server, registry: server.tools.map(({ tool }) => tool.name).toSorted() };
});

/** Initializes a session with `token` and lists its tools, as an MCP client would. */
const connect = (token: string) =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    };
    const initialize = yield* httpClient.post("/mcp", {
      headers,
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
        "application/json",
      ),
    });
    const { result } = yield* decodeInitialize(yield* initialize.text);
    const listed = yield* httpClient.post("/mcp", {
      headers: {
        ...headers,
        "mcp-session-id": initialize.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      },
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
        "application/json",
      ),
    });
    const listText = yield* listed.text;
    const listJson = listText.match(/\{.*\}/s)![0];
    const { result: list } = yield* decodeToolsList(listJson);
    return {
      serverName: result.serverInfo.name,
      instructions: result.instructions,
      tools: list.tools.map((tool) => tool.name).toSorted(),
      /** The listed tools exactly as the agent receives them. */
      toolsJson: JSON.stringify(
        (JSON.parse(listJson) as { result: { tools: unknown } }).result.tools,
      ),
    };
  });

/** Calls `name` as `scope` would, without arguments. */
const callAs = (
  server: McpServer.McpServer["Service"],
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
) =>
  server.callTool({ name, arguments: {} }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(
      McpSchema.McpServerClient,
      McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "probe", version: "1.0.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "probe", version: "1.0.0" },
        },
        getClient: Effect.die("unused"),
      }),
    ),
  );

const layerHttp = Layer.mergeAll(
  NodeHttpServer.layerTest,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-access-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  NodeServices.layer,
);

it.effect(
  "a read-only agent outside Alstead Workshop is offered only reads and told what it may do",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* serveMcp;
        const session = yield* connect(sessions.readOnlyClient.token);
        expect(session.serverName).toBe("Alstead Workshop");
        expect(session.tools).toEqual(readTools.toSorted());
        expect(session.instructions).toContain(
          "Alstead Workshop is its owner's always-on environment",
        );
        expect(session.instructions).toContain("Your access is read-only.");
        expect(session.instructions).toContain("alstead_project_list");
        expect(session.instructions).not.toContain("alstead_thread_launch");
      }),
    ).pipe(Effect.provide(layerHttp)),
);

it.effect(
  "an operating agent outside Alstead Workshop is offered thread control up to its ceiling",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry } = yield* serveMcp;
        const operateTools = registry.filter(
          (name) =>
            !isBrowserOrDeviceTool(name) &&
            !isHaloTool(name) &&
            !callerThreadTools.includes(name) &&
            !environmentTools.includes(name),
        );
        expect(operateTools).toEqual(
          expect.arrayContaining([
            ...readTools,
            "alstead_thread_launch",
            "alstead_thread_send",
            "alstead_thread_interrupt",
            "alstead_pending_request_respond",
          ]),
        );
        for (const access of ["supervisedClient", "autoClient"] as const) {
          const session = yield* connect(sessions[access].token);
          expect(session.tools).toEqual(operateTools);
        }
        const auto = yield* connect(sessions.autoClient.token);
        expect(auto.instructions).toContain("You may operate threads up to runtime mode `auto`.");
        expect(auto.instructions).toContain(
          "A thread you start or change runs with at most `auto`",
        );
        expect(auto.instructions).toContain("needs full access");
        expect(auto.instructions).not.toContain("read-only.");

        const fullAccess = yield* connect(sessions.fullAccessClient.token);
        expect(fullAccess.tools).toEqual([...operateTools, ...environmentTools].toSorted());
        expect(fullAccess.instructions).toContain("up to runtime mode `full-access`");
        expect(fullAccess.instructions).toContain(
          "You may also manage projects and environment preferences",
        );
      }),
    ).pipe(Effect.provide(layerHttp)),
);

it.effect("an agent inside a Workshop thread keeps its thread tools and gets no orientation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { registry } = yield* serveMcp;
      const full = yield* connect(sessions.threadWithBrowserAndDevices.token);
      expect(full.tools).toEqual(registry.filter((name) => !isHaloTool(name)));
      expect(full.tools).toEqual(expect.arrayContaining(callerThreadTools));
      expect(full.instructions).toBeUndefined();

      const plain = yield* connect(sessions.threadWithoutBrowserOrDevices.token);
      expect(plain.tools).toEqual(
        registry.filter((name) => !isBrowserOrDeviceTool(name) && !isHaloTool(name)),
      );
    }),
  ).pipe(Effect.provide(layerHttp)),
);

// sha256 of the tool list a thread with browser and device access gets when it never set
// `agentToolProfile`: the list from bc5933046, before tool profiles existed, plus the Board's
// tools (board_file_card, board_read, board_assign_card), Co-Work (ask_coworker_agent),
// `ScheduledTaskRunStatus` `"skipped"` (P1-7c), and `html_render` `autoVerify`/verification fields.
// Update it only alongside a deliberate change to a tool's name, description or schema.
const BASE_FULL_TOOL_LIST_SHA256 =
  "49ace4ceac9499cf47703000bdc49c5b263a6a03ae0daccb88097cb8a93f4369";

it.effect("a thread that never set a tool profile is listed the tools it had before profiles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* serveMcp;
      const { toolsJson } = yield* connect(sessions.threadWithBrowserAndDevices.token);
      const digest = yield* Effect.promise(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(toolsJson)),
      );
      expect(Buffer.from(digest).toString("hex")).toBe(BASE_FULL_TOOL_LIST_SHA256);
    }),
  ).pipe(Effect.provide(layerHttp)),
);

it.effect("a lean thread is listed exactly the lean tools, each one Workshop registers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { registry } = yield* serveMcp;
      const lean = yield* connect(sessions.leanThread.token);
      expect(lean.tools).toEqual(LEAN_MCP_TOOL_NAMES.toSorted());
      expect(LEAN_MCP_TOOL_NAMES.filter((name) => !registry.includes(name))).toEqual([]);
      expect(lean.instructions).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerHttp)),
);

/**
 * The lean texts every provider channel sends: the system prompt (OpenCode 1 and 2; Pi's bridge
 * sends the same text), Cursor's first prompt, ACP's prompt in both modes (Grok, Antigravity),
 * Codex's additional context and Claude's system prompt append.
 */
const leanInstructionTexts = () => {
  const prompt = "Inspect the repository.";
  const acp = (interactionMode: "default" | "plan") =>
    t3AcpPromptWithInstructions({
      prompt,
      state: { interactionMode, hasT3Mcp: true, toolProfile: "lean" },
    });
  const claude = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    },
    nativeThreadId: "lean-thread",
    resume: false,
    cwd: null,
    mcpServers: { alstead: { type: "http", url: "http://127.0.0.1/mcp" } },
    toolProfile: "lean",
  }).systemPrompt;
  return {
    system: t3OrchestrationSystemPrompt(true, "lean") ?? "",
    cursor: t3OrchestrationPromptForFirstRun({
      prompt,
      runOrdinal: 1,
      hasT3Mcp: true,
      toolProfile: "lean",
    }),
    acpDefault: acp("default"),
    acpPlan: acp("plan"),
    codex: JSON.stringify(
      buildCodexAdditionalContext(
        { model: "gpt-5.3-codex", reasoningEffort: "high" },
        { browser: false, device: false, toolProfile: "lean" },
      ),
    ),
    claude: JSON.stringify(claude),
  };
};

/** Registered tools `text` names, bare or behind a harness prefix such as `mcp__alstead__`. */
const namedTools = (text: string, tools: ReadonlyArray<string>) =>
  tools.filter((name) => new RegExp(`(?:^|[^a-z0-9_]|__)${name}(?![a-z0-9_])`).test(text));

it.effect("nothing a lean session reads names a tool lean leaves out", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { registry } = yield* serveMcp;
      const outside = registry.filter((name) => !LEAN_MCP_TOOL_NAMES.includes(name));
      const { toolsJson } = yield* connect(sessions.leanThreadAsIssued.token);
      const tools = JSON.parse(toolsJson) as ReadonlyArray<{ readonly name: string }>;
      // alstead_thread_update's own action values share pull request tool names; they name no tool.
      const ownActions: Readonly<Record<string, ReadonlyArray<string>>> = {
        alstead_thread_update: ["link_pull_request", "unlink_pull_request"],
      };
      for (const tool of tools) {
        const named = namedTools(JSON.stringify(tool), outside).filter(
          (name) => !ownActions[tool.name]?.includes(name),
        );
        expect(named, tool.name).toEqual([]);
      }
      for (const [channel, text] of Object.entries(leanInstructionTexts())) {
        // Codex and Claude also send the runtime text every session gets, whatever its profile
        // and even without Workshop's MCP server. Its pull request block names its tools only
        // "when the alstead MCP server exposes" them, so it never sends a lean agent to one.
        const withoutRuntimeBlock = text.replace(
          /<pull_request_linking>[\s\S]*?<\/pull_request_linking>/g,
          "",
        );
        expect(namedTools(withoutRuntimeBlock, outside), channel).toEqual([]);
      }
    }),
  ).pipe(Effect.provide(layerHttp)),
);

// A lean credential holds no preview or device capability. That costs it nothing only while no
// lean tool needs either; a lean tool that did would be silently missing from every lean session.
it.effect("a lean credential without browser or devices still reaches every lean tool", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* serveMcp;
      const { tools } = yield* connect(sessions.leanThreadAsIssued.token);
      expect(tools).toEqual(LEAN_MCP_TOOL_NAMES.toSorted());
      expect(tools).toHaveLength(33);
    }),
  ).pipe(Effect.provide(layerHttp)),
);

it.effect("every registered tool a session is not offered is refused when called", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { server, registry } = yield* serveMcp;
      for (const { token, scope } of Object.values(sessions)) {
        const offered = new Set((yield* connect(token)).tools);
        // Unoffered tools are refused before they run, so calling them here is safe.
        for (const name of registry.filter((tool) => !offered.has(tool))) {
          const refused = yield* callAs(server, scope, name).pipe(Effect.flip);
          expect(refused.message, `${name} for ${token}`).toBe(`Tool '${name}' not found`);
        }
      }
    }),
  ).pipe(Effect.provide(layerHttp)),
);

it.effect(
  "advertises dynamic ServerSettings.externalAgentPublicOrigin in 401 WWW-Authenticate header",
  () =>
    Effect.gen(function* () {
      let settingsService: ServerSettings.ServerSettingsService["Service"] | undefined;
      const routes = Layer.effectDiscard(
        ServerSettings.ServerSettingsService.pipe(
          Effect.tap((service) => Effect.sync(() => (settingsService = service))),
        ),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.succeed(undefined),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: () => Effect.succeed(undefined),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provide(PreviewAutomationBroker.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(layerStubServices),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-www-auth-test-" })),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      const probeRequest = () =>
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            host: "dynamic.workshop.example",
            "x-forwarded-proto": "https",
          },
          body: "{}",
        });

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (web) =>
          Effect.gen(function* () {
            const before = yield* Effect.promise(() => web.handler(probeRequest()));
            expect(before.status).toBe(401);
            expect(before.headers.get("www-authenticate")).toBe(
              'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
            );

            yield* settingsService!.updateSettings({
              externalAgentPublicOrigin: "https://Dynamic.Workshop.Example/",
            });
            const afterSet = yield* Effect.promise(() => web.handler(probeRequest()));
            expect(afterSet.status).toBe(401);
            expect(afterSet.headers.get("www-authenticate")).toBe(
              'Bearer resource_metadata="https://dynamic.workshop.example/.well-known/oauth-protected-resource/mcp"',
            );

            yield* settingsService!.updateSettings({ externalAgentPublicOrigin: null });
            const afterClear = yield* Effect.promise(() => web.handler(probeRequest()));
            expect(afterClear.status).toBe(401);
            expect(afterClear.headers.get("www-authenticate")).toBe(
              'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
            );
          }),
        (web) => Effect.promise(() => web.dispose()),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
