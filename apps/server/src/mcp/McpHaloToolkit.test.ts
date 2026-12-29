import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as HaloService from "../halo/HaloService.ts";
import { encodePng } from "../halo/PixelVerify.ts";
import type { NativeHands } from "../halo/NativeHandsProcess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("environment-halo-test");
const threadId = ThreadId.make("thread-halo-test");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  toolProfile: "full" | "lean" = "full",
) => ({
  environmentId,
  requestNamespace: "provider-session-halo-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-halo-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  toolProfile,
  issuedAt: 1,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-halo-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-halo-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

function makeTestPngBase64(width = 64, height = 64): string {
  const data = new Uint8Array(width * height * 3);
  data.fill(180);
  return encodePng({ width, height, channels: 3, data }).toString("base64");
}

function makeFakeHands(): NativeHands {
  const pngBase64 = makeTestPngBase64(100, 100);
  return {
    ready: true,
    async request<T>(op: string, params: Record<string, unknown> = {}): Promise<T> {
      switch (op) {
        case "screenshot":
        case "zoom":
          return {
            displayId: 1,
            pngBase64,
            width: 100,
            height: 100,
            points: { x: 0, y: 0, w: 100, h: 100 },
            scale: 1,
            frameId: 1,
            config: "display-1-notes",
          } as T;
        case "frontmost":
          return {
            app: "Notes",
            bundleId: "com.apple.Notes",
            pid: 4242,
            window: { title: "Scratchpad", x: 0, y: 0, w: 100, h: 100, windowId: 7 },
            config: "display-1-notes",
          } as T;
        case "windows":
          return {
            windows: [
              {
                windowId: 7,
                pid: 4242,
                app: "Notes",
                title: "Scratchpad",
                x: 0,
                y: 0,
                w: 100,
                h: 100,
                layer: 0,
                onScreen: true,
              },
            ],
          } as T;
        case "cursor":
          return { x: 50, y: 50 } as T;
        case "user_idle":
          return {
            keyMs: 10_000,
            clickMs: 10_000,
            scrollMs: 10_000,
            moveMs: 10_000,
            foreignMs: 10_000,
          } as T;
        case "element_at":
          return {
            role: "AXButton",
            subrole: null,
            title: "Save",
            description: null,
            value: null,
            frame: { x: 40, y: 40, w: 20, h: 20 },
            app: "Notes",
          } as T;
        case "focused_text":
          return {
            role: "AXTextArea",
            subrole: null,
            title: "Body",
            value: "hello",
            selectedText: "",
            secure: false,
            app: "Notes",
            frame: { x: 10, y: 10, w: 80, h: 80 },
          } as T;
        case "ax_tree":
          return {
            app: "Notes",
            pid: 4242,
            window: "Scratchpad",
            count: 1,
            cached: true,
            ageMs: 5,
            treeMs: 4,
            truncated: false,
            nodes: [
              {
                i: 1,
                depth: 1,
                role: "AXButton",
                title: "Save",
                x: 40,
                y: 40,
                w: 20,
                h: 20,
                pressable: true,
              },
            ],
          } as T;
        case "find_element":
          return {
            app: "Notes",
            window: "Scratchpad",
            found: true,
            unique: true,
            candidates: 1,
            tier: "exact",
            element: {
              i: 1,
              depth: 1,
              role: "AXButton",
              title: String(params["name"] ?? "Save"),
              x: 40,
              y: 40,
              w: 20,
              h: 20,
              pressable: true,
              app: "Notes",
              score: 1,
              label: String(params["name"] ?? "Save"),
              center: { x: 50, y: 50 },
            },
            cached: true,
            treeMs: 2,
            nodes: 1,
            truncated: false,
            ms: 2,
          } as T;
        case "click":
          return { x: params["x"] ?? 50, y: params["y"] ?? 50, button: "left", count: 1 } as T;
        case "type":
          return {
            characters: String(params["text"] ?? "").length,
            events: String(params["text"] ?? "").length,
            via: "ax",
            attempts: 1,
            verified: true,
            field: "Body",
          } as T;
        default:
          return {} as T;
      }
    },
  };
}

const makeLayerTest = () => {
  const haloLayer = Layer.effect(
    HaloService.HaloService,
    HaloService.makeHaloService({
      hands: makeFakeHands(),
      platform: "darwin",
      helperAvailable: true,
      helperPath: "/fake/alstead-halo-hands",
      initialPermissions: {
        accessibility: true,
        screenRecording: true,
        inputMonitoring: true,
        fullDiskAccess: false,
      },
    }),
  );

  return McpHttpServer.layerHaloToolkit.pipe(
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provideMerge(haloLayer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-halo-toolkit-test-" })),
    Layer.provide(NodeServices.layer),
  );
};

it.effect("hides HALO tools when the thread lacks the halo capability", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const denied = yield* server
        .callTool({ name: "halo_frontmost", arguments: {} })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["orchestration"]),
          ),
          Effect.flip,
        );
      expect(denied.message).toBe("Tool 'halo_frontmost' not found");
    }).pipe(Effect.provide(makeLayerTest())),
  ),
);

it.effect("exposes all 24 HALO tools when armed and returns image blocks for screenshot/zoom", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const halo = yield* HaloService.HaloService;
      yield* halo.setArmed({ armed: true });

      const names = server.tools.map(({ tool }) => tool.name);
      expect(names).toContain("halo_screenshot");
      expect(names).toContain("halo_zoom");
      expect(names).toContain("halo_locate");
      expect(names).toContain("halo_click");
      expect(names).toContain("halo_click_element");
      expect(names).toContain("halo_click_target");
      expect(names).toContain("halo_type");
      expect(names).toContain("halo_annotate");
      expect(names).toContain("halo_run_steps");
      expect(names).toHaveLength(24);

      const scope = invocation(["halo"], "full");
      const shotResult = yield* server
        .callTool({ name: "halo_screenshot", arguments: { quick: true } })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      expect(shotResult.isError).toBe(false);
      expect(shotResult.content.map((block) => block.type)).toEqual(["text", "image"]);

      const clickResult = yield* server
        .callTool({ name: "halo_click_element", arguments: { name: "Save" } })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      expect(clickResult.isError).toBe(false);

      const batchResult = yield* server
        .callTool({
          name: "halo_run_steps",
          arguments: {
            steps: [
              { kind: "click_element", name: "Save" },
              { kind: "type", text: "batch ok" },
            ],
          },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      expect(batchResult.isError).toBe(false);
      expect(JSON.stringify(batchResult)).toContain("Executed 2/2 steps");

      // Lean profile admits HALO when includeInLeanProfile=true and rejects immediately when turned off
      const leanFrontmost = yield* server
        .callTool({ name: "halo_frontmost", arguments: {} })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["halo"], "lean"),
          ),
        );
      expect(leanFrontmost.isError).toBe(false);

      yield* halo.updateSettings({ includeInLeanProfile: false });
      const leanBlocked = yield* server
        .callTool({ name: "halo_frontmost", arguments: {} })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["halo"], "lean"),
          ),
          Effect.flip,
        );
      expect(leanBlocked.message).toBe("Tool 'halo_frontmost' not found");
    }).pipe(Effect.provide(makeLayerTest())),
  ),
);

it.effect(
  "strictly requires the halo capability and non-plan mode even while armed, and reflects arm/disarm dynamically for authorized threads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const halo = yield* HaloService.HaloService;
        const authorizedThreadScope = invocation(["orchestration", "halo"], "full");
        const unauthorizedThreadScope = invocation(["orchestration"], "full");
        const externalClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:external",
          thread: undefined,
          client: { sessionId: "ext-1", label: "External OAuth Client", access: "full-access" },
          capabilities: new Set(["orchestration", "halo"]),
          issuedAt: 1,
        };

        const callWith = (
          scope: McpInvocationContext.McpInvocationScope,
          name: string,
          args: Record<string, unknown> = {},
        ) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            );

        // 1) While disarmed: even an authorized thread sees 0 HALO tools and calls are not found.
        const disarmedFrontmost = yield* callWith(authorizedThreadScope, "halo_frontmost").pipe(
          Effect.flip,
        );
        expect(disarmedFrontmost.message).toBe("Tool 'halo_frontmost' not found");

        // 2) Arm HALO: authorized thread with "halo" capability immediately sees & calls tools.
        yield* halo.setArmed({ armed: true });

        const shot = yield* callWith(authorizedThreadScope, "halo_screenshot", { quick: true });
        expect(shot.isError).toBe(false);
        expect(shot.content.map((b) => b.type)).toEqual(["text", "image"]);

        const front = yield* callWith(authorizedThreadScope, "halo_frontmost");
        expect(front.isError).toBe(false);

        const ann = yield* callWith(authorizedThreadScope, "halo_annotate", {
          kind: "stroke",
          points: [
            { x: 10, y: 10 },
            { x: 20, y: 20 },
          ],
        });
        expect(ann.isError).toBe(false);

        // Unauthorized thread without "halo" capability (e.g. non-HALO or delegated subagent)
        // MUST remain denied even while HALO is armed!
        for (const toolName of [
          "halo_screenshot",
          "halo_frontmost",
          "halo_click",
          "halo_annotate",
        ]) {
          const deniedNoCap = yield* callWith(
            unauthorizedThreadScope,
            toolName,
            toolName === "halo_annotate" ? { kind: "clear" } : {},
          ).pipe(Effect.flip);
          expect(deniedNoCap.message).toBe(`Tool '${toolName}' not found`);
        }

        // External OAuth client is ALWAYS refused even while armed and even if token claimed "halo".
        const extDenied = yield* callWith(externalClientScope, "halo_frontmost").pipe(Effect.flip);
        expect(extDenied.message).toBe("Tool 'halo_frontmost' not found");

        // 3) Disarm HALO: immediately blocked for screenshot, frontmost, and annotate!
        yield* halo.setArmed({ armed: false });

        for (const toolName of ["halo_screenshot", "halo_frontmost", "halo_annotate"]) {
          const blocked = yield* callWith(
            authorizedThreadScope,
            toolName,
            toolName === "halo_annotate" ? { kind: "clear" } : {},
          ).pipe(Effect.flip);
          expect(blocked.message).toBe(`Tool '${toolName}' not found`);
        }
      }).pipe(Effect.provide(makeLayerTest())),
    ),
);

it.effect(
  "blocks plan-mode threads from invoking HALO tools even with halo capability while armed",
  () => {
    const haloLayer = Layer.effect(
      HaloService.HaloService,
      HaloService.makeHaloService({
        hands: makeFakeHands(),
        platform: "darwin",
        helperAvailable: true,
        helperPath: "/fake/alstead-halo-hands",
        initialPermissions: {
          accessibility: true,
          screenRecording: true,
          inputMonitoring: true,
          fullDiskAccess: false,
        },
      }),
    );
    const planThreadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { interactionMode: "plan" })),
    });
    const planLayer = McpHttpServer.layerHaloToolkit.pipe(
      Layer.provideMerge(McpServer.McpServer.layer),
      Layer.provideMerge(planThreadsLayer),
      Layer.provideMerge(haloLayer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-halo-plan-test-" })),
      Layer.provide(NodeServices.layer),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const halo = yield* HaloService.HaloService;
        yield* halo.setArmed({ armed: true });
        const scope = invocation(["orchestration", "halo"], "full");

        const frontmostResult = yield* server
          .callTool({ name: "halo_frontmost", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );
        expect(frontmostResult.isError).toBe(true);
        expect(JSON.stringify(frontmostResult)).toContain("plan mode");

        const shotResult = yield* server
          .callTool({ name: "halo_screenshot", arguments: { quick: true } })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );
        expect(shotResult.isError).toBe(true);
        expect(JSON.stringify(shotResult)).toContain("plan mode");
      }).pipe(Effect.provide(planLayer)),
    );
  },
);
