import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_HALO_SETTINGS,
  InferenceServerId,
  type InferenceServerModel,
  type InferenceServerSnapshot,
} from "@alstead/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as InferenceAdmission from "../../inference/InferenceAdmission.ts";
import * as InferenceServerRegistry from "../../inference/InferenceServerRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  buildGroundingPrompt,
  computeRefineCropRect,
  parseGroundingResponse,
  resolveGrounderProfile,
  scoreGrounderModelCandidate,
} from "./GroundingModelProfiles.ts";
import {
  HaloGrounder,
  isHaloGrounderError,
  layer as HaloGrounderLayer,
  makeHaloGrounderWith,
  selectGrounderBackend,
  type ResolvedGrounderBackend,
} from "./HaloGrounder.ts";

const GIB = 1024 ** 3;

const makeSnapshot = (
  id: string,
  overrides: Partial<InferenceServerSnapshot> = {},
): InferenceServerSnapshot => ({
  id: InferenceServerId.make(id),
  displayName: id,
  baseUrl: "http://127.0.0.1:11434/v1",
  enabled: true,
  status: "ready",
  checkedAt: null,
  models: [],
  apiProtocols: ["chat-completions"],
  ...overrides,
});

describe("GroundingModelProfiles", () => {
  it("auto-detects model profiles for UI-TARS, Qwen-VL, GroundGUI, and generic VLMs", () => {
    expect(resolveGrounderProfile("ui-tars-1.5-7b:q4_k_m", "auto")).toBe("ui-tars");
    expect(resolveGrounderProfile("os-atlas-7b", "auto")).toBe("ui-tars");
    expect(resolveGrounderProfile("qwen3-vl:8b", "auto")).toBe("qwen-vl");
    expect(resolveGrounderProfile("groundgui-8b", "auto")).toBe("qwen-vl");
    expect(resolveGrounderProfile("qwen3.6:35b", "auto")).toBe("qwen-vl");
    expect(resolveGrounderProfile("gemma4:12b", "auto")).toBe("generic");
    expect(resolveGrounderProfile("gemma4:12b", "ui-tars")).toBe("ui-tars");
  });

  it("ranks dedicated compact grounders ahead of huge VLMs and rejects text-only models", () => {
    const textOnly: InferenceServerModel = {
      id: "gpt-oss:20b",
      capabilities: { image: { supported: false, source: "reported" } },
    };
    const uiTars: InferenceServerModel = {
      id: "ui-tars-1.5-7b",
      capabilities: { image: { supported: true, source: "reported" } },
    };
    const qwen8b: InferenceServerModel = {
      id: "qwen3-vl:8b",
      capabilities: { image: { supported: true, source: "reported" } },
    };
    const qwen72b: InferenceServerModel = {
      id: "qwen2.5-vl:72b",
      capabilities: { image: { supported: true, source: "reported" } },
    };

    expect(scoreGrounderModelCandidate(textOnly)).toBeNull();
    const sUiTars = scoreGrounderModelCandidate(uiTars)!;
    const sQwen8b = scoreGrounderModelCandidate(qwen8b)!;
    const sQwen72b = scoreGrounderModelCandidate(qwen72b)!;
    expect(sUiTars).toBeGreaterThan(sQwen8b);
    expect(sQwen8b).toBeGreaterThan(sQwen72b);
  });

  it("penalizes thinking-only VLMs and models with reasoningEfforts while keeping them as fallback", () => {
    const qwenInstruct: InferenceServerModel = {
      id: "qwen3-vl:8b-instruct",
      capabilities: { image: { supported: true, source: "reported" } },
    };
    const qwenReasoning: InferenceServerModel = {
      id: "qwen3-vl:8b",
      capabilities: { image: { supported: true, source: "reported" } },
      reasoningEfforts: ["low", "medium", "high"],
    };
    const qwenThinking: InferenceServerModel = {
      id: "dhiltgen/qwen3-vl:8b-thinking",
      capabilities: { image: { supported: true, source: "reported" } },
      reasoningEfforts: ["low", "medium", "high"],
    };
    const gemmaNonThinking: InferenceServerModel = {
      id: "gemma3:4b",
      capabilities: { image: { supported: true, source: "reported" } },
    };

    const sInstruct = scoreGrounderModelCandidate(qwenInstruct)!;
    const sReasoning = scoreGrounderModelCandidate(qwenReasoning)!;
    const sThinking = scoreGrounderModelCandidate(qwenThinking)!;
    const sGemma = scoreGrounderModelCandidate(gemmaNonThinking)!;

    expect(sInstruct - sReasoning).toBe(12);
    expect(sInstruct).toBeGreaterThan(sThinking);
    expect(sGemma).toBeGreaterThan(sThinking);
    expect(sThinking).not.toBeNull();
    expect(sThinking).toBeGreaterThan(0);
  });

  it("parses strict JSON norm1000 coordinates, strips <think> blocks, and maps bboxes", () => {
    const raw = `<think>Looking at the bottom right corner.</think>
{"found":true,"x":500,"y":250,"bbox":[450,200,550,300],"coord_space":"norm1000","confidence":0.92}`;
    const parsed = parseGroundingResponse(raw, "qwen-vl", 1280, 800);
    expect(parsed).toEqual({
      found: true,
      pixelX: 640,
      pixelY: 200,
      bboxPixels: { x: 576, y: 160, w: 128, h: 80 },
      confidence: 0.92,
      rawCoordSpace: "norm1000",
    });
  });

  it("parses UI-TARS start_box, fractional norm01, and raw pixel coordinates", () => {
    const tars = parseGroundingResponse(
      "Thought: click button\nAction: click(start_box='(250,500)')",
      "ui-tars",
      1200,
      800,
    );
    expect(tars).toEqual({
      found: true,
      pixelX: 300,
      pixelY: 400,
      confidence: 0.78,
      rawCoordSpace: "norm1000",
    });

    const norm01 = parseGroundingResponse(
      '{"found":true,"x":0.5,"y":0.25,"confidence":0.88}',
      "generic",
      1000,
      600,
    );
    expect(norm01).toEqual({
      found: true,
      pixelX: 500,
      pixelY: 150,
      confidence: 0.88,
      rawCoordSpace: "norm01",
    });

    const rawPx = parseGroundingResponse(
      '{"found":true,"x":1150,"y":700,"coord_space":"pixels","confidence":0.9}',
      "generic",
      1280,
      800,
    );
    expect(rawPx).toEqual({
      found: true,
      pixelX: 1150,
      pixelY: 700,
      confidence: 0.9,
      rawCoordSpace: "pixels",
    });
  });

  it("rejects out-of-bounds predictions and explicit not-found replies", () => {
    expect(
      parseGroundingResponse('{"found":false,"reason":"button offscreen"}', "qwen-vl", 1280, 800),
    ).toEqual({ found: false, reason: "button offscreen" });

    expect(
      parseGroundingResponse(
        '{"found":true,"x":1500,"y":900,"coord_space":"norm1000"}',
        "qwen-vl",
        1280,
        800,
      ),
    ).toEqual({ found: false, reason: "predicted coordinates out of image bounds" });

    expect(parseGroundingResponse("NOT_FOUND", "generic", 1280, 800)).toEqual({
      found: false,
      reason: "target not visible",
    });
  });

  it("clamps Retina refinement crops cleanly inside display bounds", () => {
    const display = { x: 0, y: 0, w: 1512, h: 982 };
    expect(computeRefineCropRect({ x: 20, y: 15 }, display, 360)).toEqual({
      x: 0,
      y: 0,
      w: 360,
      h: 360,
    });
    expect(computeRefineCropRect({ x: 1490, y: 970 }, display, 360)).toEqual({
      x: 1152,
      y: 622,
      w: 360,
      h: 360,
    });
  });

  it("builds crop-aware prompts with role and region hints", () => {
    const prompt = buildGroundingPrompt({
      profile: "qwen-vl",
      target: "blue Reply button",
      role: "button",
      regionHint: "bottom-right",
      imageWidth: 1280,
      imageHeight: 800,
      isCropPass: true,
    });
    expect(prompt.user).toContain("blue Reply button");
    expect(prompt.user).toContain("bottom-right");
    expect(prompt.user).toContain("zoomed native-resolution crop");
  });
});

describe("selectGrounderBackend & HaloGrounder", () => {
  it("auto-selects loopback grounding server and warns on tight unified memory co-residency", () => {
    const localOllama = makeSnapshot("ollama", {
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [
        { id: "gpt-oss:20b", capabilities: { image: { supported: false, source: "reported" } } },
        {
          id: "qwen3-vl:8b",
          sizeBytes: 6 * GIB,
          capabilities: { image: { supported: true, source: "reported" } },
        },
      ],
    });
    const remoteLan = makeSnapshot("lan-box", {
      baseUrl: "http://192.168.1.50:11434/v1",
      models: [
        {
          id: "gemma4:12b",
          capabilities: { image: { supported: true, source: "reported" } },
        },
      ],
    });

    const resolved = selectGrounderBackend([remoteLan, localOllama], {}, DEFAULT_HALO_SETTINGS, {
      memory: {
        availableGb: 4.5,
        totalGb: 36,
        pressure: "warn",
        unifiedMemory: true,
      },
      loadedModels: [{ modelId: "qwen3.6:35b", serverId: InferenceServerId.make("ollama") }],
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.serverId).toBe("ollama");
    expect(resolved!.model.id).toBe("qwen3-vl:8b");
    expect(resolved!.profile).toBe("qwen-vl");
    expect(resolved!.memoryWarning).toContain("exceeds available memory headroom");
  });

  it("honors explicit dedicated sidecar server and model overrides without memory warning when resident", () => {
    const sidecar = makeSnapshot("mlx-grounder", {
      displayName: "MLX Grounder",
      baseUrl: "http://127.0.0.1:8081/v1",
      models: [
        {
          id: "ui-tars-1.5-7b",
          sizeBytes: 5 * GIB,
          capabilities: { image: { supported: true, source: "reported" } },
        },
      ],
    });

    const resolved = selectGrounderBackend(
      [sidecar],
      { "mlx-grounder": { enabled: true, apiKey: "sidecar-key" } },
      {
        ...DEFAULT_HALO_SETTINGS,
        grounderServerId: "mlx-grounder",
        grounderModel: "ui-tars-1.5-7b",
      },
      {
        memory: {
          availableGb: 20,
          totalGb: 64,
          pressure: "normal",
          unifiedMemory: true,
        },
        loadedModels: [
          { modelId: "ui-tars-1.5-7b", serverId: InferenceServerId.make("mlx-grounder") },
        ],
      },
    );
    expect(resolved).not.toBeNull();
    expect(resolved!.serverId).toBe("mlx-grounder");
    expect(resolved!.apiKey).toBe("sidecar-key");
    expect(resolved!.profile).toBe("ui-tars");
    expect(resolved!.memoryWarning).toBeNull();
  });

  it("returns null when grounderMode is off or ax_only", () => {
    const snap = makeSnapshot("ollama", {
      models: [
        { id: "qwen3-vl:8b", capabilities: { image: { supported: true, source: "reported" } } },
      ],
    });
    expect(
      selectGrounderBackend([snap], {}, { ...DEFAULT_HALO_SETTINGS, grounderMode: "off" }),
    ).toBeNull();
    expect(
      selectGrounderBackend([snap], {}, { ...DEFAULT_HALO_SETTINGS, grounderMode: "ax_only" }),
    ).toBeNull();
  });

  it.effect("grounds visual targets end-to-end via injected model invoker", () =>
    Effect.gen(function* () {
      const fakeBackend: ResolvedGrounderBackend = {
        serverId: InferenceServerId.make("ollama"),
        serverName: "Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "",
        model: { id: "qwen3-vl:8b" },
        profile: "qwen-vl",
        memoryWarning: null,
      };
      const grounder = yield* makeHaloGrounderWith({
        resolveBackend: () => Effect.succeed(fakeBackend),
        invokeModel: () =>
          Effect.succeed(
            '{"found":true,"x":500,"y":500,"coord_space":"norm1000","confidence":0.95}',
          ),
      });

      const status = yield* grounder.inspectStatus(DEFAULT_HALO_SETTINGS);
      expect(status.available).toBe(true);
      expect(status.resolvedModel).toBe("qwen3-vl:8b");

      const hit = yield* grounder.groundVisual({
        settings: DEFAULT_HALO_SETTINGS,
        target: "Save button",
        pngBase64: "AAAA",
        imageWidth: 1280,
        imageHeight: 800,
      });
      expect(hit.found).toBe(true);
      if (hit.found) {
        expect(hit.pixelX).toBe(640);
        expect(hit.pixelY).toBe(400);
        expect(hit.confidence).toBe(0.95);
        expect(hit.modelId).toBe("qwen3-vl:8b");
      }
    }),
  );

  it.effect(
    "sends non-thinking flags and surfaces an actionable error when reasoning exhausts max_tokens",
    () =>
      Effect.gen(function* () {
        const capturedPayloads: Array<Record<string, unknown>> = [];
        const fakeBackend: ResolvedGrounderBackend = {
          serverId: InferenceServerId.make("ollama"),
          serverName: "Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "",
          model: { id: "dhiltgen/qwen3-vl:8b-thinking" },
          profile: "qwen-vl",
          memoryWarning: null,
        };

        const mockClient = HttpClient.make((request) =>
          Effect.sync(() => {
            if (request.body._tag === "Uint8Array") {
              const raw = new TextDecoder().decode(request.body.body);
              capturedPayloads.push(JSON.parse(raw) as Record<string, unknown>);
            }
            const body = JSON.stringify({
              choices: [
                {
                  finish_reason: "length",
                  message: {
                    role: "assistant",
                    content: "",
                    reasoning: "Let me carefully analyze the desktop screenshot step by step...",
                  },
                },
              ],
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
            );
          }),
        );

        const grounder = yield* makeHaloGrounderWith({
          resolveBackend: () => Effect.succeed(fakeBackend),
        }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));

        const err = yield* Effect.flip(
          grounder.groundVisual({
            settings: DEFAULT_HALO_SETTINGS,
            target: "Save button",
            pngBase64: "AAAA",
            imageWidth: 1280,
            imageHeight: 800,
          }),
        );

        expect(capturedPayloads).toHaveLength(1);
        expect(capturedPayloads[0]?.think).toBe(false);
        expect(capturedPayloads[0]?.reasoning_effort).toBe("none");
        expect(capturedPayloads[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });

        expect(isHaloGrounderError(err)).toBe(true);
        expect(err.stage).toBe("parse");
        expect(err.message).toContain("exhausted max_tokens");
        expect(err.message).toContain("reasoning");
        expect(err.message).toContain("qwen3-vl:8b-instruct");
        expect(err.message).toContain("qwen2.5vl:7b");
        expect(err.message).toContain("ui-tars");
      }),
  );

  it.effect(
    "surfaces an actionable error when whitespace content accompanies reasoning_content",
    () =>
      Effect.gen(function* () {
        const fakeBackend: ResolvedGrounderBackend = {
          serverId: InferenceServerId.make("ollama"),
          serverName: "Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "",
          model: { id: "qwen3-vl:8b-thinking" },
          profile: "qwen-vl",
          memoryWarning: null,
        };

        const mockClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  choices: [
                    {
                      finish_reason: "stop",
                      message: {
                        content: "   ",
                        reasoning_content: "Thinking through the button location...",
                      },
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          ),
        );

        const grounder = yield* makeHaloGrounderWith({
          resolveBackend: () => Effect.succeed(fakeBackend),
        }).pipe(Effect.provideService(HttpClient.HttpClient, mockClient));

        const err = yield* Effect.flip(
          grounder.groundVisual({
            settings: DEFAULT_HALO_SETTINGS,
            target: "Cancel button",
            pngBase64: "AAAA",
            imageWidth: 1280,
            imageHeight: 800,
          }),
        );

        expect(isHaloGrounderError(err)).toBe(true);
        expect(err.stage).toBe("parse");
        expect(err.message).toContain("reasoning");
        expect(err.message).toContain("qwen3-vl:8b-instruct");
      }),
  );

  it.effect(
    "HaloGrounder.layer resolves ServerSettingsService API keys/enabled flags and acquires InferenceAdmission",
    () =>
      Effect.gen(function* () {
        const lanServerId = InferenceServerId.make("lan-vision");
        const disabledServerId = InferenceServerId.make("disabled-vision");
        const capturedAuthHeaders: Array<string | undefined> = [];
        const admittedTickets: Array<InferenceAdmission.AdmissionTicket> = [];

        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          makeSnapshot(disabledServerId, {
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [
              {
                id: "ui-tars-1.5-7b",
                capabilities: { image: { supported: true, source: "reported" } },
              },
            ],
          }),
          makeSnapshot(lanServerId, {
            baseUrl: "http://127.0.0.1:1234/v1",
            models: [
              {
                id: "qwen3-vl:8b-instruct",
                capabilities: { image: { supported: true, source: "reported" } },
              },
            ],
          }),
        ];

        const mockRegistryLayer = Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
          current: Effect.succeed(snapshots),
          streamChanges: Stream.empty,
          refresh: () => Effect.succeed(snapshots),
          servedContextWindow: () => Effect.succeed(undefined),
          publishGatewayQueue: () => Effect.void,
          unloadModel: (serverId, modelId) =>
            Effect.succeed({ unloaded: true, serverId, modelId, message: "ok" }),
        });

        const mockSettingsLayer = ServerSettings.layerTest({
          inferenceServers: {
            [disabledServerId]: {
              displayName: "Disabled Vision",
              baseUrl: "http://127.0.0.1:11434/v1",
              apiKey: "",
              enabled: false,
            },
            [lanServerId]: {
              displayName: "LAN Vision",
              baseUrl: "http://127.0.0.1:1234/v1",
              apiKey: "lan-secret-bearer-token",
              enabled: true,
            },
          },
        });

        const mockAdmissionLayer = Layer.succeed(InferenceAdmission.InferenceAdmission, {
          admit: (ticket) =>
            Effect.sync(() => {
              admittedTickets.push(ticket);
            }),
          getQueueStats: () =>
            Effect.succeed({ activeCount: 0, waitingCount: 0, interactiveCount: 0 }),
        });

        const mockHttpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              capturedAuthHeaders.push(request.headers["authorization"]);
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    choices: [
                      {
                        finish_reason: "stop",
                        message: {
                          content:
                            '{"found":true,"x":500,"y":500,"coord_space":"norm1000","confidence":0.94}',
                        },
                      },
                    ],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }),
          ),
        );

        const composedLayer = HaloGrounderLayer.pipe(
          Layer.provide(mockAdmissionLayer),
          Layer.provide(mockRegistryLayer),
          Layer.provide(mockSettingsLayer),
          Layer.provide(mockHttpLayer),
        );

        const result = yield* Effect.gen(function* () {
          const grounder = yield* HaloGrounder;
          const status = yield* grounder.inspectStatus(DEFAULT_HALO_SETTINGS);
          const hit = yield* grounder.groundVisual({
            settings: DEFAULT_HALO_SETTINGS,
            target: "Reply button",
            pngBase64: "AAAA",
            imageWidth: 1280,
            imageHeight: 800,
          });
          return { status, hit };
        }).pipe(Effect.provide(composedLayer));

        // Disabled server is skipped even though ui-tars would otherwise outrank qwen3-vl
        expect(result.status.available).toBe(true);
        expect(result.status.resolvedServerId).toBe(lanServerId);
        expect(result.status.resolvedModel).toBe("qwen3-vl:8b-instruct");

        // Authenticated LAN server receives Bearer key from ServerSettingsService
        expect(capturedAuthHeaders).toEqual(["Bearer lan-secret-bearer-token"]);
        // Visual grounding acquires InferenceAdmission slot for the resolved server
        expect(admittedTickets).toEqual([{ serverId: lanServerId, purpose: "interactive" }]);
        expect(result.hit.found).toBe(true);
      }),
  );
});
