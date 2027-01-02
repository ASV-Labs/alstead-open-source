// @effect-diagnostics nodeBuiltinImport:off - Tests run against loopback HTTP stubs for Ollama /api/ps and /api/generate.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  BenchmarkLocalModelsResult,
  INTEL_MAC_COMPUTE_ADVISORY,
  InferenceServerId,
  type InferenceServerSnapshot,
  LocalComputeTelemetrySnapshot,
  TASK_ROUTING_WS_METHODS,
  WsWorkshopRpcGroup,
} from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as BenchmarkHistoryStore from "../persistence/BenchmarkHistoryStore.ts";
import * as InferenceRequests from "../persistence/InferenceRequests.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ComputerHardware from "../resourceTelemetry/ComputerHardware.ts";
import * as Settings from "../serverSettings.ts";
import * as InferenceAdmission from "./InferenceAdmission.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";
import { discoverLoopbackOllamaServer } from "./loopbackOllama.ts";
import { clearRecentDecodeSpeeds, recordRecentDecodeSpeed } from "./inferenceUsage.ts";
import * as LocalComputeTelemetry from "./LocalComputeTelemetry.ts";
import * as TaskModelRouter from "./TaskModelRouter.ts";

const GIB = 1024 ** 3;
const ollamaId = InferenceServerId.make("ollama");
const decodeSnapshot = Schema.decodeUnknownSync(LocalComputeTelemetrySnapshot);

const SAMPLE_VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               1000000.
Pages active:                             1500000.
Pages inactive:                            800000.
Pages speculative:                          50000.
Pages throttled:                                0.
Pages wired down:                          600000.
Pages purgeable:                           200000.
Pages occupied by compressor:              400000.
`;

describe("LocalComputeTelemetry pure parsers", () => {
  it("parses macOS vm_stat output accurately with 16KB Apple Silicon pages", () => {
    const result = LocalComputeTelemetry.parseVmStatOutput(SAMPLE_VM_STAT, 128 * GIB);
    expect(result).toBeDefined();
    // (1_500_000 + 600_000 + 400_000) * 16_384 = 40_960_000_000 bytes ~= 38.1 GB
    expect(result!.totalGb).toBe(128);
    expect(result!.usedGb).toBeCloseTo(38.1, 1);
    expect(result!.availableGb).toBeCloseTo(89.9, 1);
  });

  it("parses macOS memory_pressure levels", () => {
    expect(
      LocalComputeTelemetry.parseMemoryPressureOutput("System-wide memory free percentage: 62%"),
    ).toBe("normal");
    expect(
      LocalComputeTelemetry.parseMemoryPressureOutput("System-wide memory free percentage: 18%"),
    ).toBe("warn");
    expect(
      LocalComputeTelemetry.parseMemoryPressureOutput("System-wide memory free percentage: 7%"),
    ).toBe("critical");
    expect(
      LocalComputeTelemetry.parseMemoryPressureOutput("The system has critical memory pressure."),
    ).toBe("critical");
  });

  it("parses Ollama /api/ps active loaded models", () => {
    const models = LocalComputeTelemetry.parseOllamaPs(
      {
        models: [
          {
            name: "qwen3-coder:30b",
            size: 18_500_000_000,
            size_vram: 18_500_000_000,
            expires_at: "2026-12-11T16:00:00Z",
          },
        ],
      },
      ollamaId,
      "Ollama",
    );
    expect(models).toEqual([
      {
        serverId: ollamaId,
        modelId: "qwen3-coder:30b",
        sizeBytes: 18_500_000_000,
        sizeVramBytes: 18_500_000_000,
        expiresAt: "2026-12-11T16:00:00Z",
        engine: "Ollama",
      },
    ]);
  });

  it("parses NVIDIA nvidia-smi CSV output for RTX 3080 Ti accurately", () => {
    const parsed = LocalComputeTelemetry.parseNvidiaSmiOutput(
      "NVIDIA GeForce RTX 3080 Ti, 6144, 12288, 42",
    );
    expect(parsed).toBeDefined();
    expect(parsed!.primaryName).toBe("NVIDIA GeForce RTX 3080 Ti");
    expect(parsed!.acceleratorLabel).toBe("NVIDIA GeForce RTX 3080 Ti");
    expect(parsed!.vramUsedGb).toBe(6);
    expect(parsed!.vramTotalGb).toBe(12);
    expect(parsed!.vramAvailableGb).toBe(6);
    expect(parsed!.utilizationPercent).toBe(42);
    expect(parsed!.displaySummary).toBe("NVIDIA GeForce RTX 3080 Ti · 6.0 / 12.0 GB VRAM");
    expect(parsed!.gpus).toEqual([
      {
        name: "NVIDIA GeForce RTX 3080 Ti",
        vramUsedGb: 6,
        vramTotalGb: 12,
        vramAvailableGb: 6,
        utilizationPercent: 42,
      },
    ]);

    expect(LocalComputeTelemetry.parseNvidiaSmiOutput("")).toBeUndefined();
    const naUtil = LocalComputeTelemetry.parseNvidiaSmiOutput(
      "NVIDIA GeForce RTX 3080 Ti, 8397, 12288, [N/A]",
    );
    expect(naUtil).toBeDefined();
    expect(naUtil!.vramUsedGb).toBe(8.2);
    expect(naUtil!.vramTotalGb).toBe(12);
    expect(naUtil!.utilizationPercent).toBeUndefined();
    expect(naUtil!.displaySummary).toBe("NVIDIA GeForce RTX 3080 Ti · 8.2 / 12.0 GB VRAM");
  });

  it("formats Apple Silicon Metal accelerator label with GPU core count and safe fallback", () => {
    expect(LocalComputeTelemetry.formatAppleSiliconAcceleratorLabel(40)).toBe(
      "Apple Silicon (Metal · 40 GPU cores)",
    );
    expect(LocalComputeTelemetry.formatAppleSiliconAcceleratorLabel(1)).toBe(
      "Apple Silicon (Metal · 1 GPU core)",
    );
    expect(LocalComputeTelemetry.formatAppleSiliconAcceleratorLabel(undefined)).toBe(
      "Apple Silicon (Metal)",
    );
    expect(LocalComputeTelemetry.formatAppleSiliconAcceleratorLabel(0)).toBe(
      "Apple Silicon (Metal)",
    );
  });
});

describe("LocalComputeTelemetry service", () => {
  it.effect(
    "aggregates Unified RAM, Ollama /api/ps, live tok/s, JEV routing, model switching, and model unload",
    () =>
      Effect.gen(function* () {
        clearRecentDecodeSpeeds();
        const unloadBodies: Array<Record<string, unknown>> = [];
        let loaded = true;

        const ollamaStub = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
                const srv = NodeHttp.createServer((req, res) => {
                  let body = "";
                  req.on("data", (chunk) => {
                    body += String(chunk);
                  });
                  req.on("end", () => {
                    if (req.method === "GET" && req.url === "/api/ps") {
                      res.writeHead(200, { "content-type": "application/json" });
                      res.end(
                        JSON.stringify({
                          models: loaded
                            ? [
                                {
                                  name: "qwen3-coder:30b",
                                  size: 18_500_000_000,
                                  size_vram: 18_500_000_000,
                                  expires_at: "2026-12-11T16:00:00Z",
                                },
                              ]
                            : [],
                        }),
                      );
                      return;
                    }
                    if (req.method === "POST" && req.url === "/api/generate") {
                      const parsed = JSON.parse(body) as Record<string, unknown>;
                      unloadBodies.push(parsed);
                      if (parsed.keep_alive === 0) loaded = false;
                      res.writeHead(200, { "content-type": "application/json" });
                      res.end(JSON.stringify({ done: true, done_reason: "unload" }));
                      return;
                    }
                    res.writeHead(404).end();
                  });
                });
                srv.listen(0, "127.0.0.1", () => {
                  const addr = srv.address();
                  if (addr === null || typeof addr === "string") throw new Error("no port");
                  resolve({
                    port: addr.port,
                    close: () => {
                      srv.closeAllConnections();
                      srv.close();
                    },
                  });
                });
              }),
          ),
          (srv) => Effect.sync(srv.close),
        );

        const baseUrl = `http://127.0.0.1:${ollamaStub.port}/v1`;
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: ollamaId,
            displayName: "Local Ollama",
            baseUrl,
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-11T15:10:00.000Z",
            engine: "Ollama",
            onThisComputer: true,
            models: [
              { id: "qwen3:8b", sizeBytes: 5_200_000_000, quantization: "Q4_K_M" },
              { id: "qwen3-coder:30b", sizeBytes: 18_500_000_000, quantization: "Q4_K_M" },
            ],
          },
        ];

        recordRecentDecodeSpeed({
          serverId: ollamaId,
          model: "qwen3-coder:30b",
          completionTokens: 256,
          decodeMs: 4_000,
        });

        const telemetryLayer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            totalMemory: () => 128 * GIB,
            freeMemory: () => 80 * GIB,
            arch: () => "arm64",
            nowIso: () => "2026-12-11T15:15:40.000Z",
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            TaskModelRouter.layer,
            Settings.layerTest({
              inferenceServers: {
                [ollamaId]: { baseUrl, apiKey: "", enabled: true },
              },
            }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed(snapshots),
              unloadModel: (serverId, modelId) =>
                Effect.flatMap(Effect.service(HttpClient.HttpClient), (httpClient) =>
                  InferenceServerRegistry.unloadOllamaModel(
                    httpClient,
                    `http://127.0.0.1:${ollamaStub.port}`,
                    "",
                    serverId,
                    modelId,
                  ),
                ).pipe(Effect.provide(FetchHttpClient.layer)),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-11T15:15:40.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 128 * GIB,
                unifiedMemory: true,
                chip: "Apple M3 Max",
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (input) =>
                Effect.succeed({
                  code: 0 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout:
                    input.command === "/usr/bin/vm_stat"
                      ? SAMPLE_VM_STAT
                      : "System-wide memory free percentage: 68%",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ]),
        );

        const program = Effect.gen(function* () {
          const telemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;

          const snap = yield* telemetry.getSnapshot();
          expect(decodeSnapshot(snap)).toEqual(snap);
          expect(snap.engine).toBe("Apple Silicon · Ollama");
          expect(snap.isLocal).toBe(true);
          expect(snap.memory.platformKind).toBe("apple-silicon");
          expect(snap.memory.acceleratorLabel).toBe("Apple Silicon (Metal)");
          expect(snap.memory.totalGb).toBe(128);
          expect(snap.memory.usedGb).toBeCloseTo(38.1, 1);
          expect(snap.memory.pressure).toBe("normal");
          expect(snap.loadedModels).toHaveLength(1);
          expect(snap.loadedModels[0]?.modelId).toBe("qwen3-coder:30b");
          expect(snap.tokensPerSecond).toBe(63.8);

          // Route a coding task via JEV
          const routed = yield* telemetry.routeTask({
            prompt: "Refactor this TypeScript module and fix the diff",
          });
          expect(routed.receipt.decidedLane).toBe("code");
          expect(routed.receipt.selectedModel).toBe("qwen3-coder:30b");
          expect(routed.receipt.unifiedRamGb).toBeCloseTo(38.1, 1);

          // Switch active model + assign quick lane
          const switched = yield* telemetry.switchLocalModel({
            serverId: ollamaId,
            modelId: "qwen3:8b",
            lane: "quick",
          });
          expect(switched.activeModel.modelId).toBe("qwen3:8b");
          expect(switched.policy.laneModels.quick?.modelId).toBe("qwen3:8b");

          // Unload model from Unified RAM
          const unloaded = yield* telemetry.unloadModel({
            serverId: ollamaId,
            modelId: "qwen3-coder:30b",
          });
          expect(unloaded.unloaded).toBe(true);
          expect(unloadBodies).toEqual([{ model: "qwen3-coder:30b", keep_alive: 0 }]);

          const afterUnload = yield* telemetry.getSnapshot();
          expect(afterUnload.loadedModels).toHaveLength(0);
        });

        yield* program.pipe(Effect.provide(telemetryLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "classifies Windows NVIDIA CUDA (RTX 3080 Ti) via nvidia-smi with 1500ms timeout and falls back gracefully when absent",
    () =>
      Effect.gen(function* () {
        const seenCommands: Array<ProcessRunner.ProcessRunInput> = [];
        let nvidiaAvailable = true;

        const winSnapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: ollamaId,
            displayName: "Local Ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-11T15:10:00.000Z",
            engine: "Ollama",
            onThisComputer: true,
            models: [{ id: "qwen3:8b", sizeBytes: 5_200_000_000, quantization: "Q4_K_M" }],
          },
        ];

        const makeWinLayer = () =>
          Layer.effect(
            LocalComputeTelemetry.LocalComputeTelemetry,
            LocalComputeTelemetry.makeWith({
              totalMemory: () => 32 * GIB,
              freeMemory: () => 18 * GIB,
              arch: () => "x64",
              nowIso: () => "2026-12-11T15:15:40.000Z",
            }),
          ).pipe(
            Layer.provide([
              FetchHttpClient.layer,
              TaskModelRouter.layer,
              Settings.layerTest({ inferenceServers: {} }),
              Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
                current: Effect.succeed(winSnapshots),
              }),
              Layer.succeed(InferenceRequests.InferenceRequestLog, {
                record: () => Effect.void,
                summarize: () =>
                  Effect.succeed({
                    window: "24h",
                    generatedAt: "2026-12-11T15:15:40.000Z",
                    rows: [],
                  }),
                latestForThread: () => Effect.succeed(null),
              }),
              Layer.succeed(ComputerHardware.ComputerHardware, {
                read: Effect.succeed({
                  totalMemoryBytes: 32 * GIB,
                  unifiedMemory: false,
                  gpus: [],
                }),
              }),
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: (input) => {
                  seenCommands.push(input);
                  if (!nvidiaAvailable) {
                    return Effect.succeed({
                      code: 1 as ProcessRunner.ProcessRunOutput["code"],
                      signal: null,
                      timedOut: false,
                      stdout: "",
                      stderr: "nvidia-smi not found",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    });
                  }
                  return Effect.succeed({
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    signal: null,
                    timedOut: false,
                    stdout: "NVIDIA GeForce RTX 3080 Ti, 6144, 12288, 42\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  });
                },
              }),
            ]),
          );

        const cudaSnap = yield* Effect.flatMap(LocalComputeTelemetry.LocalComputeTelemetry, (t) =>
          t.getSnapshot(),
        ).pipe(Effect.provide(makeWinLayer()));

        expect(decodeSnapshot(cudaSnap)).toEqual(cudaSnap);
        expect(cudaSnap.memory.platformKind).toBe("nvidia-cuda");
        expect(cudaSnap.memory.acceleratorLabel).toBe("NVIDIA GeForce RTX 3080 Ti");
        expect(cudaSnap.memory.memoryLabel).toBe("VRAM");
        expect(cudaSnap.memory.vramUsedGb).toBe(6);
        expect(cudaSnap.memory.vramTotalGb).toBe(12);
        expect(cudaSnap.memory.gpuUtilizationPercent).toBe(42);
        expect(cudaSnap.memory.unifiedMemory).toBe(false);
        expect(cudaSnap.engine).toBe("NVIDIA GeForce RTX 3080 Ti · Ollama");
        expect(seenCommands[0]?.command).toBe("nvidia-smi");
        expect(seenCommands[0]?.timeout).toEqual(Duration.millis(4000));

        nvidiaAvailable = false;
        const cpuFallbackSnap = yield* Effect.flatMap(
          LocalComputeTelemetry.LocalComputeTelemetry,
          (t) => t.getSnapshot(),
        ).pipe(Effect.provide(makeWinLayer()));

        expect(decodeSnapshot(cpuFallbackSnap)).toEqual(cpuFallbackSnap);
        expect(cpuFallbackSnap.memory.platformKind).toBe("cpu-only");
        expect(cpuFallbackSnap.memory.acceleratorLabel).toBe("Windows (CPU)");
        expect(cpuFallbackSnap.memory.totalGb).toBe(32);
        expect(cpuFallbackSnap.memory.usedGb).toBe(14);
        expect(cpuFallbackSnap.memory.vramTotalGb).toBeUndefined();
      }),
  );

  it.effect("classifies Intel Mac (darwin + x64) with CPU label and cloud advisory", () =>
    Effect.gen(function* () {
      const intelLayer = Layer.effect(
        LocalComputeTelemetry.LocalComputeTelemetry,
        LocalComputeTelemetry.makeWith({
          totalMemory: () => 32 * GIB,
          freeMemory: () => 16 * GIB,
          arch: () => "x64",
          nowIso: () => "2026-12-11T15:15:40.000Z",
          defaultLoopbackOllamaUrl: null,
        }),
      ).pipe(
        Layer.provide([
          FetchHttpClient.layer,
          TaskModelRouter.layer,
          Settings.layerTest({ inferenceServers: {} }),
          Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
            current: Effect.succeed([]),
          }),
          Layer.succeed(InferenceRequests.InferenceRequestLog, {
            record: () => Effect.void,
            summarize: () =>
              Effect.succeed({
                window: "24h",
                generatedAt: "2026-12-11T15:15:40.000Z",
                rows: [],
              }),
            latestForThread: () => Effect.succeed(null),
          }),
          Layer.succeed(ComputerHardware.ComputerHardware, {
            read: Effect.succeed({
              totalMemoryBytes: 32 * GIB,
              unifiedMemory: false,
              chip: "Intel(R) Core(TM) i9-9980HK",
              gpus: [],
            }),
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.succeed({
                code: 0 as ProcessRunner.ProcessRunOutput["code"],
                signal: null,
                timedOut: false,
                stdout:
                  input.command === "/usr/bin/vm_stat"
                    ? `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages active:                             2097152.
Pages wired down:                         1048576.
Pages occupied by compressor:             1048576.`
                    : "System-wide memory free percentage: 50%",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              }),
          }),
        ]),
      );

      const intelSnap = yield* Effect.flatMap(LocalComputeTelemetry.LocalComputeTelemetry, (t) =>
        t.getSnapshot(),
      ).pipe(Effect.provide(intelLayer));

      expect(decodeSnapshot(intelSnap)).toEqual(intelSnap);
      expect(intelSnap.memory.platformKind).toBe("intel-mac");
      expect(intelSnap.memory.acceleratorLabel).toBe("Intel Mac (CPU)");
      expect(intelSnap.memory.unifiedMemory).toBe(false);
      expect(intelSnap.memory.advisory).toBe(INTEL_MAC_COMPUTE_ADVISORY);
      expect(intelSnap.engine).toBe("Intel Mac (CPU) · Cloud");
    }),
  );

  it.effect(
    "probes Apple Silicon Metal GPU core count via ioreg once per server process and surfaces it in acceleratorLabel",
    () =>
      Effect.gen(function* () {
        let ioregCalls = 0;

        const appleSiliconLayer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            totalMemory: () => 128 * GIB,
            freeMemory: () => 80 * GIB,
            arch: () => "arm64",
            nowIso: () => "2026-12-14T02:00:00.000Z",
            defaultLoopbackOllamaUrl: null,
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            TaskModelRouter.layer,
            Settings.layerTest({ inferenceServers: {} }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed([]),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-14T02:00:00.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 128 * GIB,
                unifiedMemory: true,
                chip: "Apple M5 Max",
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (input) => {
                if (input.command === ComputerHardware.APPLE_METAL_IOREG_PATH) {
                  ioregCalls += 1;
                  expect(input.args).toEqual(ComputerHardware.APPLE_METAL_IOREG_ARGS);
                  return Effect.succeed({
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    signal: null,
                    timedOut: false,
                    stdout: `+-o AGXAcceleratorG17X  <class AGXAcceleratorG17X>\n      "model" = "Apple M5 Max"\n      "gpu-core-count" = 40\n`,
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  });
                }
                return Effect.succeed({
                  code: 0 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout:
                    input.command === "/usr/bin/vm_stat"
                      ? SAMPLE_VM_STAT
                      : "System-wide memory free percentage: 68%",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                });
              },
            }),
          ]),
        );

        const [snap1, snap2, snap3] = yield* Effect.flatMap(
          LocalComputeTelemetry.LocalComputeTelemetry,
          (t) => Effect.all([t.getSnapshot(), t.getSnapshot(), t.getSnapshot()]),
        ).pipe(Effect.provide(appleSiliconLayer));

        expect(decodeSnapshot(snap1)).toEqual(snap1);
        expect(snap1.memory.acceleratorLabel).toBe("Apple Silicon (Metal · 40 GPU cores)");
        expect(snap2.memory.acceleratorLabel).toBe("Apple Silicon (Metal · 40 GPU cores)");
        expect(snap3.memory.acceleratorLabel).toBe("Apple Silicon (Metal · 40 GPU cores)");
        expect(ioregCalls).toBe(1);
      }),
  );
});

const decodeBenchmarkResult = Schema.decodeUnknownSync(BenchmarkLocalModelsResult);

describe("LocalComputeTelemetry benchmark & JEV lane auto-tuner", () => {
  it("enforces strict credential-free loopback URLs (127.0.0.1, localhost, ::1)", () => {
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("http://localhost:11434/v1")).toBe(true);
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("http://[::1]:11434/v1")).toBe(true);
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("https://localhost:8443/v1")).toBe(true);

    // Reject remote cloud APIs, LAN hosts, embedded credentials, query strings, and non-HTTP schemes
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("http://192.168.1.42:11434/v1")).toBe(
      false,
    );
    expect(
      LocalComputeTelemetry.isStrictLoopbackBaseUrl("http://user:pass@127.0.0.1:11434/v1"),
    ).toBe(false);
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("http://127.0.0.1:11434/v1?x=1")).toBe(
      false,
    );
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("file:///etc/passwd")).toBe(false);
    expect(LocalComputeTelemetry.isStrictLoopbackBaseUrl("not-a-url")).toBe(false);
  });

  it("computeRecommendedLaneModels assigns optimal quick, code, deep, and vision lanes", () => {
    const recommended = LocalComputeTelemetry.computeRecommendedLaneModels([
      {
        serverId: ollamaId,
        modelId: "qwen3:4b",
        status: "ok",
        ttftMs: 110,
        tokensPerSecond: 115.4,
        sizeBytes: 2.6 * GIB,
        vision: false,
      },
      {
        serverId: ollamaId,
        modelId: "qwen3-coder:30b",
        status: "ok",
        ttftMs: 320,
        tokensPerSecond: 54.2,
        sizeBytes: 18.5 * GIB,
        vision: false,
      },
      {
        serverId: ollamaId,
        modelId: "deepseek-r1:70b",
        status: "ok",
        ttftMs: 920,
        tokensPerSecond: 19.8,
        sizeBytes: 42 * GIB,
        vision: false,
      },
      {
        serverId: ollamaId,
        modelId: "gemma4:26b",
        status: "ok",
        ttftMs: 410,
        tokensPerSecond: 44.0,
        sizeBytes: 16 * GIB,
        vision: true,
      },
      {
        serverId: ollamaId,
        modelId: "broken-coder:14b",
        status: "error",
        ttftMs: null,
        tokensPerSecond: null,
        sizeBytes: 9 * GIB,
      },
      {
        serverId: InferenceServerId.make("cloud"),
        modelId: "gpt-4o",
        status: "skipped",
        ttftMs: null,
        tokensPerSecond: null,
      },
    ]);

    expect(recommended.quick).toEqual({ serverId: ollamaId, modelId: "qwen3:4b" });
    expect(recommended.code).toEqual({ serverId: ollamaId, modelId: "qwen3-coder:30b" });
    expect(recommended.deep).toEqual({ serverId: ollamaId, modelId: "deepseek-r1:70b" });
    expect(recommended.vision).toEqual({ serverId: ollamaId, modelId: "gemma4:26b" });

    // Vision lane stays unassigned when no vision-capable model succeeded; recognizes devstral/llava patterns
    const noVision = LocalComputeTelemetry.computeRecommendedLaneModels([
      {
        serverId: ollamaId,
        modelId: "devstral:24b",
        status: "ok",
        ttftMs: 280,
        tokensPerSecond: 48,
        sizeBytes: 14 * GIB,
        vision: false,
      },
      {
        serverId: ollamaId,
        modelId: "llama3.2:3b",
        status: "ok",
        ttftMs: 90,
        tokensPerSecond: 130,
        sizeBytes: 2 * GIB,
        vision: false,
      },
    ]);
    expect(noVision.quick?.modelId).toBe("llama3.2:3b");
    expect(noVision.code?.modelId).toBe("devstral:24b");
    expect(noVision.deep?.modelId).toBe("devstral:24b");
    expect(noVision.vision).toBeUndefined();

    // Name-based vision detection (vl / llava) when explicit vision flag is absent
    const inferredVision = LocalComputeTelemetry.computeRecommendedLaneModels([
      {
        serverId: ollamaId,
        modelId: "qwen2.5-vl:7b",
        status: "ok",
        ttftMs: 180,
        tokensPerSecond: 72,
        sizeBytes: 5 * GIB,
      },
    ]);
    expect(inferredVision.vision?.modelId).toBe("qwen2.5-vl:7b");

    // Empty when all entries failed/skipped
    expect(
      LocalComputeTelemetry.computeRecommendedLaneModels([
        {
          serverId: ollamaId,
          modelId: "qwen3:8b",
          status: "skipped",
          ttftMs: null,
          tokensPerSecond: null,
        },
      ]),
    ).toEqual({});
  });

  it.effect(
    "benchmarks loopback models sequentially 1-at-a-time, measures TTFT + tok/s, skips remote servers ($0), guarantees Effect.ensuring unload on error, and supports autoApplyLanes",
    () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const seenBodies: Array<Record<string, unknown>> = [];
        const seenAuthHeaders: Array<string | undefined> = [];
        let activeInFlight = 0;
        let maxInFlight = 0;

        const stub = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
                const srv = NodeHttp.createServer((req, res) => {
                  let rawBody = "";
                  req.on("data", (chunk) => {
                    rawBody += String(chunk);
                  });
                  req.on("end", () => {
                    if (req.method === "POST" && req.url === "/v1/chat/completions") {
                      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
                      const model = String(parsed.model ?? "");
                      seenBodies.push(parsed);
                      seenAuthHeaders.push(req.headers.authorization);
                      activeInFlight += 1;
                      maxInFlight = Math.max(maxInFlight, activeInFlight);
                      events.push(`start:${model}`);

                      if (model === "broken-model:7b") {
                        // @effect-diagnostics-next-line globalTimers:off -- Node http.createServer mock callback outside Effect runtime
                        setTimeout(() => {
                          events.push(`end:${model}`);
                          activeInFlight -= 1;
                          res.writeHead(500, { "content-type": "application/json" });
                          res.end(JSON.stringify({ error: "oom" }));
                        }, 15);
                        return;
                      }

                      if (model === "redirect-model:7b") {
                        events.push(`end:${model}`);
                        activeInFlight -= 1;
                        res.writeHead(302, {
                          location: "https://api.openai.com/v1/chat/completions",
                        });
                        res.end();
                        return;
                      }

                      res.writeHead(200, {
                        "content-type": "text/event-stream",
                        "cache-control": "no-cache",
                      });
                      const firstDelay = model === "qwen3:4b" ? 15 : 35;
                      const secondDelay = model === "qwen3:4b" ? 40 : 120;
                      const tokenCount = model === "qwen3:4b" ? 40 : 32;

                      // @effect-diagnostics-next-line globalTimers:off -- Node http.createServer mock callback outside Effect runtime
                      setTimeout(() => {
                        res.write(
                          `data: ${JSON.stringify({ choices: [{ delta: { content: "export " } }] })}\n\n`,
                        );
                        // @effect-diagnostics-next-line globalTimers:off -- Node http.createServer mock callback outside Effect runtime
                        setTimeout(() => {
                          res.write(
                            `data: ${JSON.stringify({ choices: [{ delta: { content: "function sumNumbers(xs: number[]) { return xs.reduce((a, b) => a + b, 0); }" } }] })}\n\n`,
                          );
                          res.write(
                            `data: ${JSON.stringify({ choices: [], usage: { completion_tokens: tokenCount } })}\n\n`,
                          );
                          res.write("data: [DONE]\n\n");
                          events.push(`end:${model}`);
                          activeInFlight -= 1;
                          res.end();
                        }, secondDelay);
                      }, firstDelay);
                      return;
                    }
                    res.writeHead(404).end();
                  });
                });
                srv.listen(0, "127.0.0.1", () => {
                  const addr = srv.address();
                  if (addr === null || typeof addr === "string") throw new Error("no port");
                  resolve({
                    port: addr.port,
                    close: () => {
                      srv.closeAllConnections();
                      srv.close();
                    },
                  });
                });
              }),
          ),
          (srv) => Effect.sync(srv.close),
        );

        const localBaseUrl = `http://127.0.0.1:${stub.port}/v1`;
        const remoteId = InferenceServerId.make("remote-cloud");
        const credLoopbackId = InferenceServerId.make("cred-loopback");
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: remoteId,
            displayName: "Remote Cloud API",
            baseUrl: "https://api.openai.com/v1",
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-12T02:00:00.000Z",
            engine: "Cloud",
            models: [{ id: "gpt-4o", sizeBytes: 100 * GIB }],
          },
          {
            id: credLoopbackId,
            displayName: "Credentialed Loopback",
            baseUrl: "http://user:pass@127.0.0.1:11434/v1",
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-12T02:00:00.000Z",
            engine: "Ollama",
            models: [{ id: "secret-model:7b", sizeBytes: 4 * GIB }],
          },
          {
            id: ollamaId,
            displayName: "Local Ollama",
            baseUrl: localBaseUrl,
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-12T02:00:00.000Z",
            engine: "Ollama",
            onThisComputer: true,
            models: [
              { id: "qwen3:4b", sizeBytes: Math.round(2.6 * GIB) },
              { id: "qwen3-coder:30b", sizeBytes: Math.round(18.5 * GIB) },
              { id: "broken-model:7b", sizeBytes: Math.round(4.5 * GIB) },
              { id: "redirect-model:7b", sizeBytes: Math.round(4.5 * GIB) },
            ],
          },
        ];

        const unloadedModels: Array<string> = [];

        const telemetryLayer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            nowIso: () => "2026-12-12T02:15:00.000Z",
            benchmarkTimeoutMs: 5_000,
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            TaskModelRouter.layer,
            Settings.layerTest({
              inferenceServers: {
                [ollamaId]: { baseUrl: localBaseUrl, apiKey: "", enabled: true },
                [remoteId]: { baseUrl: "https://api.openai.com/v1", apiKey: "", enabled: true },
                [credLoopbackId]: {
                  baseUrl: "http://user:pass@127.0.0.1:11434/v1",
                  apiKey: "",
                  enabled: true,
                },
              },
            }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed(snapshots),
              unloadModel: (serverId, modelId) =>
                Effect.sync(() => {
                  events.push(`unload:${modelId}`);
                  unloadedModels.push(`${serverId}:${modelId}`);
                  return {
                    unloaded: true,
                    serverId,
                    modelId,
                    message: "Unloaded",
                  };
                }),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-12T02:15:00.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 128 * GIB,
                unifiedMemory: true,
                chip: "Apple M3 Max",
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: () =>
                Effect.succeed({
                  code: 0 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ]),
        );

        const program = Effect.gen(function* () {
          const telemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;

          const result = yield* telemetry.benchmarkLocalModels({
            maxModels: 6,
            autoApplyLanes: true,
          });
          expect(decodeBenchmarkResult(result)).toEqual(result);
          expect(result.costUsd).toBe(0);
          expect(result.entries).toHaveLength(6);

          // Strictly sequential 1-at-a-time execution
          expect(maxInFlight).toBe(1);
          expect(events).toEqual([
            "start:qwen3:4b",
            "end:qwen3:4b",
            "unload:qwen3:4b",
            "start:qwen3-coder:30b",
            "end:qwen3-coder:30b",
            "unload:qwen3-coder:30b",
            "start:broken-model:7b",
            "end:broken-model:7b",
            "unload:broken-model:7b",
            "start:redirect-model:7b",
            "end:redirect-model:7b",
            "unload:redirect-model:7b",
          ]);

          // Verify streaming payload options and credential-free requests
          expect(seenBodies).toHaveLength(4);
          for (const body of seenBodies) {
            expect(body.stream).toBe(true);
            expect(body.max_tokens).toBe(48);
            expect(body.temperature).toBe(0);
            expect(body.reasoning_effort).toBe("none");
            expect(body.stream_options).toEqual({ include_usage: true });
          }
          expect(seenAuthHeaders.every((header) => header === undefined)).toBe(true);

          // Check individual entries
          const byModel = new Map(result.entries.map((entry) => [entry.modelId, entry]));
          const quickEntry = byModel.get("qwen3:4b")!;
          expect(quickEntry.status).toBe("ok");
          expect(quickEntry.ttftMs).not.toBeNull();
          expect(quickEntry.ttftMs!).toBeGreaterThan(0);
          expect(quickEntry.tokensPerSecond).not.toBeNull();
          expect(quickEntry.tokensPerSecond!).toBeGreaterThan(0);
          expect(quickEntry.outputTokens).toBe(40);
          expect(quickEntry.recommendedLane).toBe("quick");
          expect(quickEntry.unloadedAfterRun).toBe(true);

          const codeEntry = byModel.get("qwen3-coder:30b")!;
          expect(codeEntry.status).toBe("ok");
          expect(codeEntry.outputTokens).toBe(32);
          expect(codeEntry.recommendedLane).toBe("code");
          expect(codeEntry.unloadedAfterRun).toBe(true);

          // Error & redirect models still unloaded cleanly via Effect.ensuring
          const brokenEntry = byModel.get("broken-model:7b")!;
          expect(brokenEntry.status).toBe("error");
          expect(brokenEntry.error).toContain("500");
          expect(brokenEntry.unloadedAfterRun).toBe(true);

          const redirectEntry = byModel.get("redirect-model:7b")!;
          expect(redirectEntry.status).toBe("error");
          expect(redirectEntry.error).toContain("redirect");
          expect(redirectEntry.unloadedAfterRun).toBe(true);

          // Non-loopback and credentialed servers skipped cleanly with zero network traffic
          const remoteEntry = byModel.get("gpt-4o")!;
          expect(remoteEntry.status).toBe("skipped");
          expect(remoteEntry.unloadedAfterRun).toBe(false);
          expect(remoteEntry.error).toContain("loopback");

          const credEntry = byModel.get("secret-model:7b")!;
          expect(credEntry.status).toBe("skipped");
          expect(credEntry.unloadedAfterRun).toBe(false);

          // Only the 4 loopback models were unloaded (never remote servers)
          expect(unloadedModels).toEqual([
            "ollama:qwen3:4b",
            "ollama:qwen3-coder:30b",
            "ollama:broken-model:7b",
            "ollama:redirect-model:7b",
          ]);

          // Recommended lanes & autoApplyLanes persistence
          expect(result.recommendedLaneModels.quick).toEqual({
            serverId: ollamaId,
            modelId: "qwen3:4b",
          });
          expect(result.recommendedLaneModels.code).toEqual({
            serverId: ollamaId,
            modelId: "qwen3-coder:30b",
          });
          expect(result.appliedPolicy).toBeDefined();
          expect(result.appliedPolicy?.enabled).toBe(true);
          expect(result.appliedPolicy?.mode).toBe("auto-jev");
          expect(result.appliedPolicy?.laneModels.quick?.modelId).toBe("qwen3:4b");
          expect(result.appliedPolicy?.laneModels.code?.modelId).toBe("qwen3-coder:30b");

          const persisted = yield* telemetry.getPolicy();
          expect(persisted).toEqual(result.appliedPolicy);
        });

        yield* program.pipe(Effect.provide(telemetryLayer));
      }).pipe(Effect.scoped),
  );

  it.live(
    "enforces bounded timeout per model and still runs Effect.ensuring unload on timeout",
    () =>
      Effect.gen(function* () {
        let unloadCalled = false;
        const slowFetch: typeof fetch = (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });

        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: ollamaId,
            displayName: "Local Ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-12T02:00:00.000Z",
            engine: "Ollama",
            models: [{ id: "stalled-model:70b", sizeBytes: 40 * GIB }],
          },
        ];

        const layer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            nowIso: () => "2026-12-12T02:15:00.000Z",
            fetchImpl: slowFetch,
            benchmarkTimeoutMs: 40,
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            TaskModelRouter.layer,
            Settings.layerTest({
              inferenceServers: {
                [ollamaId]: { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", enabled: true },
              },
            }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed(snapshots),
              unloadModel: (serverId, modelId) =>
                Effect.sync(() => {
                  unloadCalled = true;
                  return { unloaded: true, serverId, modelId, message: "Unloaded" };
                }),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-12T02:15:00.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 64 * GIB,
                unifiedMemory: true,
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: () =>
                Effect.succeed({
                  code: 0 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ]),
        );

        const result = yield* Effect.flatMap(LocalComputeTelemetry.LocalComputeTelemetry, (t) =>
          t.benchmarkLocalModels({}),
        ).pipe(Effect.provide(layer));

        expect(unloadCalled).toBe(true);
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.status).toBe("error");
        expect(result.entries[0]?.error).toContain("timed out");
        expect(result.entries[0]?.unloadedAfterRun).toBe(true);
        expect(result.recommendedLaneModels).toEqual({});
        expect(result.appliedPolicy).toBeUndefined();
      }),
  );

  it.effect(
    "enforces RpcScopeAuthorization (orchestration:operate) for localCompute.benchmarkModels in WsWorkshopRpcGroup",
    () =>
      Effect.gen(function* () {
        type WorkshopRpcTag = RpcGroup.Rpcs<typeof WsWorkshopRpcGroup>["_tag"];
        const target = TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels;
        const group = WsWorkshopRpcGroup.omit(
          ...[...WsWorkshopRpcGroup.requests.keys()].filter(
            (tag): tag is Exclude<WorkshopRpcTag, typeof target> => tag !== target,
          ),
        );

        let handled = 0;
        const handler = group.toLayerHandler(target, () =>
          Effect.sync(() => {
            handled += 1;
            return {
              startedAt: "2026-12-12T02:00:00.000Z",
              completedAt: "2026-12-12T02:00:01.000Z",
              totalDurationMs: 1_000,
              costUsd: 0 as const,
              entries: [],
              recommendedLaneModels: {},
            };
          }),
        );

        const readOnlyClient = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(handler, RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        );
        const denied = yield* readOnlyClient[target]({}).pipe(Effect.flip);
        expect(denied).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthOrchestrationOperateScope,
        });
        expect(handled).toBe(0);

        const operateClient = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
          ),
        );
        const ok = yield* operateClient[target]({});
        expect(ok.costUsd).toBe(0);
        expect(handled).toBe(1);
      }).pipe(Effect.scoped),
  );

  it("picks compact quick models over heavy fast-decoding MoE coders for the quick lane", () => {
    const recommended = LocalComputeTelemetry.computeRecommendedLaneModels([
      {
        serverId: ollamaId,
        modelId: "qwen3.5-9b-quick:q4km",
        status: "ok",
        ttftMs: 1_910,
        tokensPerSecond: 85.7,
        sizeBytes: Math.round(5.29 * GIB),
      },
      {
        serverId: ollamaId,
        modelId: "qwen3-coder:30b",
        status: "ok",
        ttftMs: 3_308,
        tokensPerSecond: 150.6,
        sizeBytes: Math.round(17.3 * GIB),
      },
      {
        serverId: ollamaId,
        modelId: "orcarouter/Qwen4-35B-A3B-abliterated:latest",
        status: "ok",
        ttftMs: 1_792,
        tokensPerSecond: 87.9,
        sizeBytes: Math.round(30.8 * GIB),
      },
    ]);

    expect(recommended.quick?.modelId).toBe("qwen3.5-9b-quick:q4km");
    expect(recommended.code?.modelId).toBe("qwen3-coder:30b");
    expect(recommended.deep?.modelId).toBe("orcarouter/Qwen4-35B-A3B-abliterated:latest");
  });

  it.live(
    "F-12: auto-discovers native loopback Ollama on fresh install (empty registry) and benchmarks + unloads cleanly in 1 click",
    () =>
      Effect.gen(function* () {
        const unloadedModels: Array<string> = [];
        const stub = yield* Effect.promise(
          () =>
            new Promise<{ readonly origin: string; readonly close: () => Promise<void> }>(
              (resolve) => {
                const server = NodeHttp.createServer((req, res) => {
                  let rawBody = "";
                  req.on("data", (chunk) => {
                    rawBody += String(chunk);
                  });
                  req.on("end", () => {
                    if (req.url === "/api/tags" && req.method === "GET") {
                      res.writeHead(200, { "content-type": "application/json" });
                      res.end(
                        JSON.stringify({
                          models: [
                            {
                              name: "qwen3:4b",
                              size: Math.round(2.6 * GIB),
                              details: { quantization_level: "Q4_K_M" },
                            },
                            {
                              name: "qwen3-coder:30b",
                              size: Math.round(18.5 * GIB),
                              details: { quantization_level: "Q4_K_M" },
                            },
                          ],
                        }),
                      );
                      return;
                    }
                    if (req.url === "/v1/chat/completions" && req.method === "POST") {
                      res.writeHead(200, {
                        "content-type": "text/event-stream",
                        "cache-control": "no-cache",
                      });
                      res.write(
                        `data: ${JSON.stringify({ choices: [{ delta: { content: "export " } }] })}\n\n`,
                      );
                      res.write(
                        `data: ${JSON.stringify({
                          choices: [{ delta: { content: "const sum = () => 0;" } }],
                          usage: { completion_tokens: 24 },
                        })}\n\n`,
                      );
                      res.write("data: [DONE]\n\n");
                      res.end();
                      return;
                    }
                    if (req.url === "/api/generate" && req.method === "POST") {
                      const parsed = JSON.parse(rawBody || "{}") as {
                        model?: string;
                        keep_alive?: number;
                      };
                      if (parsed.keep_alive === 0 && parsed.model) {
                        unloadedModels.push(parsed.model);
                      }
                      res.writeHead(200, { "content-type": "application/json" });
                      res.end(JSON.stringify({ done: true }));
                      return;
                    }
                    res.writeHead(404);
                    res.end();
                  });
                });
                server.listen(0, "127.0.0.1", () => {
                  const addr = server.address();
                  if (addr === null || typeof addr === "string") throw new Error("no addr");
                  resolve({
                    origin: `http://127.0.0.1:${addr.port}`,
                    close: () =>
                      new Promise<void>((done) => {
                        server.closeAllConnections();
                        server.close(() => done());
                      }),
                  });
                });
              },
            ),
        );

        try {
          const layer = Layer.effect(
            LocalComputeTelemetry.LocalComputeTelemetry,
            LocalComputeTelemetry.makeWith({
              nowIso: () => "2026-12-12T03:00:00.000Z",
              benchmarkTimeoutMs: 5_000,
              defaultLoopbackOllamaUrl: stub.origin,
            }),
          ).pipe(
            Layer.provide([
              FetchHttpClient.layer,
              TaskModelRouter.layer,
              Settings.layerTest({ inferenceServers: {} }),
              // Fresh install: zero registered servers in InferenceServerRegistry!
              Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
                current: Effect.succeed([]),
                unloadModel: () => {
                  throw new Error(
                    "Should unload auto-discovered Ollama via loopback /api/generate",
                  );
                },
              }),
              Layer.succeed(InferenceRequests.InferenceRequestLog, {
                record: () => Effect.void,
                summarize: () =>
                  Effect.succeed({
                    window: "24h",
                    generatedAt: "2026-12-12T03:00:00.000Z",
                    rows: [],
                  }),
                latestForThread: () => Effect.succeed(null),
              }),
              Layer.succeed(ComputerHardware.ComputerHardware, {
                read: Effect.succeed({
                  totalMemoryBytes: 64 * GIB,
                  unifiedMemory: true,
                  chip: "Apple M3 Max",
                  gpus: [],
                }),
              }),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: () =>
                  Effect.succeed({
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    signal: null,
                    timedOut: false,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  }),
              }),
            ]),
          );

          const result = yield* Effect.flatMap(LocalComputeTelemetry.LocalComputeTelemetry, (t) =>
            t.benchmarkLocalModels({ autoApplyLanes: true }),
          ).pipe(Effect.provide(layer));

          expect(result.costUsd).toBe(0);
          expect(result.entries).toHaveLength(2);
          expect(result.entries.every((e) => e.status === "ok")).toBe(true);
          expect(result.entries.every((e) => e.unloadedAfterRun === true)).toBe(true);
          expect(unloadedModels).toEqual(["qwen3:4b", "qwen3-coder:30b"]);
          expect(result.recommendedLaneModels.quick?.modelId).toBe("qwen3:4b");
          expect(result.recommendedLaneModels.code?.modelId).toBe("qwen3-coder:30b");
          expect(result.appliedPolicy?.laneModels.quick?.modelId).toBe("qwen3:4b");
          expect(result.appliedPolicy?.laneModels.code?.modelId).toBe("qwen3-coder:30b");
        } finally {
          yield* Effect.promise(() => stub.close());
        }
      }),
  );

  it.effect(
    "F-12/F-23: fresh-install loopback discovery strictly refuses non-loopback and IPv4-mapped IPv6 origins",
    () =>
      Effect.gen(function* () {
        let called = false;
        const rejectingFetch = (async () => {
          called = true;
          throw new Error("Should never probe non-loopback origin");
        }) as typeof fetch;

        const layer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            fetchImpl: rejectingFetch,
            defaultLoopbackOllamaUrl: "http://[::ffff:169.254.169.254]:11434",
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            TaskModelRouter.layer,
            Settings.layerTest({ inferenceServers: {} }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed([]),
              unloadModel: (serverId, modelId) =>
                Effect.succeed({ unloaded: false, serverId, modelId, message: "none" }),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-12T03:00:00.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 64 * GIB,
                unifiedMemory: true,
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: () =>
                Effect.succeed({
                  code: 0 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ]),
        );

        const result = yield* Effect.flatMap(LocalComputeTelemetry.LocalComputeTelemetry, (t) =>
          t.benchmarkLocalModels({}),
        ).pipe(Effect.provide(layer));

        expect(called).toBe(false);
        expect(result.entries).toEqual([]);
        expect(result.costUsd).toBe(0);
      }),
  );

  it.effect(
    "migrates stale ollama-loopback lane policy references to registered loopback ollama and switches explicit model selection to manual mode (P1-6c)",
    () =>
      Effect.gen(function* () {
        const staleId = InferenceServerId.make("ollama-loopback");
        const router = yield* TaskModelRouter.make({
          enabled: true,
          mode: "auto-jev",
          useLocalLogprobScorer: false,
          stakesGuardEnabled: true,
          laneModels: {
            quick: { serverId: staleId, modelId: "qwen3:8b" },
            code: { serverId: staleId, modelId: "qwen3-coder:30b" },
          },
          confidenceBumpThreshold: 0.55,
        });
        const layer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            nowIso: () => "2026-12-13T12:00:00.000Z",
            defaultLoopbackOllamaUrl: null,
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            Layer.succeed(TaskModelRouter.TaskModelRouter, router),
            Settings.layerTest({
              inferenceServers: {
                [ollamaId]: {
                  baseUrl: "http://127.0.0.1:11434/v1",
                  apiKey: "",
                  enabled: true,
                },
              },
            }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed([
                {
                  id: ollamaId,
                  displayName: "Ollama",
                  baseUrl: "http://127.0.0.1:11434/v1",
                  enabled: true,
                  status: "ready",
                  checkedAt: "2026-12-13T12:00:00.000Z",
                  engine: "Ollama",
                  onThisComputer: true,
                  models: [{ id: "qwen3:8b" }, { id: "qwen3-coder:30b" }],
                },
              ]),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-13T12:00:00.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 64 * GIB,
                unifiedMemory: true,
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: () =>
                Effect.succeed({
                  code: 0 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ]),
        );

        const { snapshot, switched } = yield* Effect.gen(function* () {
          const telemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;
          const snapshot = yield* telemetry.getSnapshot();
          const switched = yield* telemetry.switchLocalModel({
            serverId: ollamaId,
            modelId: "qwen3-coder:30b",
          });
          return { snapshot, switched };
        }).pipe(Effect.provide(layer));

        // Stale "ollama-loopback" refs migrated to registered "ollama"
        expect(snapshot.policy.laneModels.quick).toEqual({
          serverId: ollamaId,
          modelId: "qwen3:8b",
        });
        expect(snapshot.policy.laneModels.code).toEqual({
          serverId: ollamaId,
          modelId: "qwen3-coder:30b",
        });
        // Explicit 1-click model switch without a lane switches mode to manual so Auto-JEV does not override it
        expect(switched.activeModel.modelId).toBe("qwen3-coder:30b");
        expect(switched.policy.mode).toBe("manual");
      }),
  );

  it.effect(
    "detects dual-daemon residency (Ollama /api/ps + LM Studio /api/v0/models), caches memory probes with single-flight TTL, and negative-caches unreachable loopback discovery",
    () =>
      Effect.gen(function* () {
        const ollamaId = InferenceServerId.make("ollama-dual");
        const lmStudioId = InferenceServerId.make("lmstudio-dual");
        const listenStub = (
          handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
        ) =>
          Effect.promise(
            () =>
              new Promise<{ readonly port: number; readonly close: () => Promise<void> }>(
                (resolve) => {
                  const srv = NodeHttp.createServer(handler);
                  srv.listen(0, "127.0.0.1", () => {
                    const addr = srv.address();
                    if (addr === null || typeof addr === "string") throw new Error("no port");
                    resolve({
                      port: addr.port,
                      close: () =>
                        new Promise<void>((done) => {
                          srv.closeAllConnections();
                          srv.close(() => done());
                        }),
                    });
                  });
                },
              ),
          );

        const ollamaStub = yield* listenStub((req, res) => {
          if (req.url === "/api/ps") {
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                models: [
                  { name: "qwen3-coder:30b", size: 18_500_000_000, size_vram: 18_500_000_000 },
                ],
              }),
            );
            return;
          }
          res.statusCode = 404;
          res.end();
        });
        const lmStudioStub = yield* listenStub((req, res) => {
          if (req.url === "/api/v0/models") {
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                data: [
                  { id: "gemma-4-26b", state: "loaded", size_bytes: 15_000_000_000 },
                  { id: "llama-3.2-3b", state: "not-loaded" },
                ],
              }),
            );
            return;
          }
          res.statusCode = 404;
          res.end();
        });

        let vmStatCalls = 0;
        let virtualNow = 10_000;

        try {
          const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
            {
              id: ollamaId,
              displayName: "Local Ollama",
              baseUrl: `http://127.0.0.1:${ollamaStub.port}/v1`,
              enabled: true,
              status: "ready",
              checkedAt: "2026-12-11T15:00:00.000Z",
              engine: "Ollama",
              onThisComputer: true,
              models: [{ id: "qwen3-coder:30b", sizeBytes: 18_500_000_000 }],
            },
            {
              id: lmStudioId,
              displayName: "LM Studio",
              baseUrl: `http://127.0.0.1:${lmStudioStub.port}/v1`,
              enabled: true,
              status: "ready",
              checkedAt: "2026-12-11T15:00:00.000Z",
              engine: "LM Studio",
              onThisComputer: true,
              models: [{ id: "gemma-4-26b", sizeBytes: 15_000_000_000 }],
            },
          ];

          const layer = Layer.effect(
            LocalComputeTelemetry.LocalComputeTelemetry,
            LocalComputeTelemetry.makeWith({
              totalMemory: () => 128 * GIB,
              freeMemory: () => 80 * GIB,
              arch: () => "arm64",
              nowIso: () => "2026-12-11T15:15:40.000Z",
              nowMs: () => virtualNow,
              snapshotCacheTtlMs: 2_000,
              defaultLoopbackOllamaUrl: null,
            }),
          ).pipe(
            Layer.provide([
              FetchHttpClient.layer,
              TaskModelRouter.layer,
              Settings.layerTest({
                inferenceServers: {
                  [ollamaId]: {
                    baseUrl: `http://127.0.0.1:${ollamaStub.port}/v1`,
                    apiKey: "",
                    enabled: true,
                  },
                  [lmStudioId]: {
                    baseUrl: `http://127.0.0.1:${lmStudioStub.port}/v1`,
                    apiKey: "",
                    enabled: true,
                  },
                },
              }),
              Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
                current: Effect.succeed(snapshots),
                unloadModel: (serverId, modelId) =>
                  Effect.succeed({ unloaded: true, serverId, modelId, message: "ok" }),
              }),
              Layer.succeed(InferenceRequests.InferenceRequestLog, {
                record: () => Effect.void,
                summarize: () =>
                  Effect.succeed({
                    window: "24h",
                    generatedAt: "2026-12-11T15:15:40.000Z",
                    rows: [],
                  }),
                latestForThread: () => Effect.succeed(null),
              }),
              Layer.succeed(ComputerHardware.ComputerHardware, {
                read: Effect.succeed({
                  totalMemoryBytes: 128 * GIB,
                  unifiedMemory: true,
                  chip: "Apple M3 Max",
                  gpus: [],
                }),
              }),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: (input) => {
                  if (input.command === "/usr/bin/vm_stat") vmStatCalls += 1;
                  return Effect.succeed({
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    signal: null,
                    timedOut: false,
                    stdout:
                      input.command === "/usr/bin/vm_stat"
                        ? SAMPLE_VM_STAT
                        : "free percentage: 68%",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  });
                },
              }),
            ]),
          );

          yield* Effect.gen(function* () {
            const telemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;
            // 5 concurrent polls coalesce into ONE vm_stat subprocess invocation
            const results = yield* Effect.all(
              Array.from({ length: 5 }, () => telemetry.getSnapshot()),
              { concurrency: "unbounded" },
            );
            expect(vmStatCalls).toBe(1);
            const snap = results[0]!;
            // Dual-daemon residency: BOTH Ollama and LM Studio loaded models are visible (not-loaded excluded)
            expect(snap.loadedModels).toHaveLength(2);
            expect(snap.loadedModels.map((m) => `${m.engine}:${m.modelId}`).toSorted()).toEqual([
              "LM Studio:gemma-4-26b",
              "Ollama:qwen3-coder:30b",
            ]);

            // Repeated poll within TTL reuses cached memory without spawning vm_stat again
            virtualNow += 1_500;
            yield* telemetry.getSnapshot();
            expect(vmStatCalls).toBe(1);

            // Poll after TTL expires refreshes vm_stat cleanly
            virtualNow += 1_000;
            yield* telemetry.getSnapshot();
            expect(vmStatCalls).toBe(2);
          }).pipe(Effect.provide(layer));
        } finally {
          yield* Effect.promise(() => Promise.all([ollamaStub.close(), lmStudioStub.close()]));
        }

        // Verify negative-cache backoff on unreachable loopback discovery
        let discoveryAttempts = 0;
        let negativeNow = 50_000;
        const negLayer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            totalMemory: () => 64 * GIB,
            freeMemory: () => 32 * GIB,
            arch: () => "arm64",
            nowIso: () => "2026-12-11T15:15:40.000Z",
            nowMs: () => negativeNow,
            snapshotCacheTtlMs: 500,
            loopbackNegativeCacheTtlMs: 15_000,
            defaultLoopbackOllamaUrl: "http://127.0.0.1:11434",
            fetchImpl: (async () => {
              discoveryAttempts += 1;
              throw new Error("ECONNREFUSED");
            }) as typeof fetch,
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            TaskModelRouter.layer,
            Settings.layerTest({ inferenceServers: {} }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed([]),
              unloadModel: (serverId, modelId) =>
                Effect.succeed({ unloaded: false, serverId, modelId, message: "none" }),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-11T15:15:40.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 64 * GIB,
                unifiedMemory: true,
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: () =>
                Effect.succeed({
                  code: 1 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ]),
        );

        yield* Effect.gen(function* () {
          const telemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;
          yield* telemetry.getSnapshot();
          const firstSweepAttempts = discoveryAttempts;
          expect(firstSweepAttempts).toBeGreaterThanOrEqual(1);
          // Even after snapshotCacheTtlMs expires, negative cache prevents hammering closed ports
          negativeNow += 5_000;
          yield* telemetry.getSnapshot();
          expect(discoveryAttempts).toBe(firstSweepAttempts);
          // After loopbackNegativeCacheTtlMs expires, probes once again
          negativeNow += 11_000;
          yield* telemetry.getSnapshot();
          expect(discoveryAttempts).toBe(firstSweepAttempts * 2);
        }).pipe(Effect.provide(negLayer));
      }),
  );

  it.effect(
    "wakes waiting getSnapshot follower fibers cleanly without deadlock when the leader fiber is interrupted",
    () =>
      Effect.gen(function* () {
        const leaderStarted = yield* Deferred.make<void>();
        const blockLeader = yield* Deferred.make<void>();
        let vmStatRuns = 0;

        const layer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            totalMemory: () => 64 * GIB,
            freeMemory: () => 32 * GIB,
            arch: () => "arm64",
            nowIso: () => "2026-12-11T15:15:40.000Z",
            defaultLoopbackOllamaUrl: null,
          }),
        ).pipe(
          Layer.provide([
            FetchHttpClient.layer,
            TaskModelRouter.layer,
            Settings.layerTest({ inferenceServers: {} }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed([]),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-11T15:15:40.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 64 * GIB,
                unifiedMemory: true,
                chip: "Apple M3 Max",
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (input) =>
                Effect.gen(function* () {
                  if (input.command === "/usr/bin/vm_stat") {
                    vmStatRuns += 1;
                    if (vmStatRuns === 1) {
                      yield* Deferred.succeed(leaderStarted, undefined);
                      yield* Deferred.await(blockLeader);
                    }
                  }
                  return {
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    signal: null,
                    timedOut: false,
                    stdout: input.command === "/usr/bin/vm_stat" ? SAMPLE_VM_STAT : "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  };
                }),
            }),
          ]),
        );

        yield* Effect.gen(function* () {
          const telemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;
          const leader = yield* telemetry.getSnapshot().pipe(Effect.forkChild);
          yield* Deferred.await(leaderStarted);
          const follower = yield* telemetry.getSnapshot().pipe(Effect.forkChild);
          yield* Effect.yieldNow;

          // Interrupt leader -> follower MUST wake, take over, and succeed without hanging!
          yield* Fiber.interrupt(leader);
          const snap = yield* Fiber.join(follower);
          expect(snap.memory.totalGb).toBe(64);
          expect(vmStatRuns).toBe(2);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "benchmarkLocalModels acquires background admission, uses native/(N-1) tok/s, and skips unload for pre-resident or interactive-busy models",
    () =>
      Effect.gen(function* () {
        const admittedTickets: Array<InferenceAdmission.AdmissionTicket> = [];
        const unloaded: Array<string> = [];
        let interactiveCount = 0;

        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: ollamaId,
            displayName: "Local Ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-12T02:00:00.000Z",
            engine: "Ollama",
            models: [
              { id: "hot-model:8b", sizeBytes: 5 * GIB },
              { id: "cold-model:8b", sizeBytes: 5 * GIB },
            ],
          },
        ];

        // Report hot-model:8b as ALREADY resident on /api/ps
        const mockHttpClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  models: [{ name: "hot-model:8b", size: 5 * GIB, size_vram: 5 * GIB }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          ),
        );

        let clockMs = 1_000;
        const mockFetch: typeof fetch = async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
          const encoder = new TextEncoder();
          if (parsed.model === "hot-model:8b") {
            // Returns native Ollama eval_count/eval_duration (50 tok/s)
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                clockMs += 100;
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      choices: [{ delta: { content: "hi" } }],
                      eval_count: 50,
                      eval_duration: 1_000_000_000,
                    })}\n\ndata: [DONE]\n\n`,
                  ),
                );
                controller.close();
              },
            });
            return new Response(body, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          // For cold-model:8b, simulate interactive traffic arriving mid-benchmark so unload is skipped too
          interactiveCount = 1;
          let step = 0;
          const body = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                step += 1;
                if (step === 1) {
                  clockMs += 50;
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`,
                    ),
                  );
                  return;
                }
                if (step === 2) {
                  clockMs += 1_000;
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        choices: [{ delta: { content: "b" } }],
                        usage: { completion_tokens: 11 },
                      })}\n\ndata: [DONE]\n\n`,
                    ),
                  );
                  controller.close();
                }
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        };

        const layer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            nowIso: () => "2026-12-12T02:15:00.000Z",
            nowMs: () => clockMs,
            fetchImpl: mockFetch,
            defaultLoopbackOllamaUrl: null,
          }),
        ).pipe(
          Layer.provide([
            Layer.succeed(HttpClient.HttpClient, mockHttpClient),
            TaskModelRouter.layer,
            Settings.layerTest({
              inferenceServers: {
                [ollamaId]: { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", enabled: true },
              },
            }),
            Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
              current: Effect.succeed(snapshots),
              unloadModel: (serverId, modelId) =>
                Effect.sync(() => {
                  unloaded.push(modelId);
                  return { unloaded: true, serverId, modelId, message: "unloaded" };
                }),
            }),
            Layer.succeed(InferenceAdmission.InferenceAdmission, {
              admit: (ticket) =>
                Effect.sync(() => {
                  admittedTickets.push(ticket);
                }),
              getQueueStats: () =>
                Effect.succeed({
                  activeCount: 1,
                  waitingCount: interactiveCount,
                  interactiveCount,
                }),
            }),
            Layer.succeed(InferenceRequests.InferenceRequestLog, {
              record: () => Effect.void,
              summarize: () =>
                Effect.succeed({
                  window: "24h",
                  generatedAt: "2026-12-12T02:15:00.000Z",
                  rows: [],
                }),
              latestForThread: () => Effect.succeed(null),
            }),
            Layer.succeed(ComputerHardware.ComputerHardware, {
              read: Effect.succeed({
                totalMemoryBytes: 64 * GIB,
                unifiedMemory: true,
                gpus: [],
              }),
            }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: () =>
                Effect.succeed({
                  code: 0 as ProcessRunner.ProcessRunOutput["code"],
                  signal: null,
                  timedOut: false,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ]),
        );

        const result = yield* Effect.flatMap(LocalComputeTelemetry.LocalComputeTelemetry, (t) =>
          t.benchmarkLocalModels({}),
        ).pipe(Effect.provide(layer));

        // Acquired background admission slots for both candidates
        expect(admittedTickets).toEqual([
          { serverId: ollamaId, purpose: "background" },
          { serverId: ollamaId, purpose: "background" },
        ]);
        // Neither pre-resident hot-model nor interactive-busy cold-model was evicted!
        expect(unloaded).toEqual([]);
        const hotEntry = result.entries.find((e) => e.modelId === "hot-model:8b")!;
        expect(hotEntry.tokensPerSecond).toBe(50);
        expect(hotEntry.unloadedAfterRun).toBe(false);
        // (11 - 1) tokens / 1.0s = 10 tok/s using (N - 1) decode formula!
        const coldEntry = result.entries.find((e) => e.modelId === "cold-model:8b")!;
        expect(coldEntry.tokensPerSecond).toBe(10);
        expect(coldEntry.unloadedAfterRun).toBe(false);
      }),
  );

  it("populates apiProtocols accurately in discoverLoopbackOllamaServer instead of fail-open undefined", async () => {
    const chatOnlyFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3:8b", size: 5 * GIB }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/v1/chat/completions")) {
        return new Response(JSON.stringify({ error: { message: "model is required" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("404 page not found", { status: 404 });
    };
    const chatOnly = await discoverLoopbackOllamaServer({ fetchImpl: chatOnlyFetch });
    expect(chatOnly?.apiProtocols).toEqual(["chat-completions"]);

    const dualProtocolFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3:8b", size: 5 * GIB }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/v1/chat/completions")) {
        return new Response("{}", { status: 400 });
      }
      if (url.endsWith("/v1/responses")) {
        return new Response(
          JSON.stringify({
            error: { type: "invalid_request_error", message: "model is required" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };
    const dual = await discoverLoopbackOllamaServer({ fetchImpl: dualProtocolFetch });
    expect(dual?.apiProtocols).toEqual(["chat-completions", "responses"]);
  });

  it.effect(
    "benchmarkLocalModels records TTFT and output tokens when thinking models stream delta.reasoning with empty content",
    () =>
      Effect.gen(function* () {
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: ollamaId,
            displayName: "Local Ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-25T21:20:00.000Z",
            engine: "Ollama",
            models: [{ id: "qwen3-vl:8b", sizeBytes: 6 * GIB }],
          },
        ];

        let clockMs = 1_000;
        const mockFetch: typeof fetch = async () => {
          const encoder = new TextEncoder();
          let step = 0;
          const body = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                step += 1;
                if (step === 1) {
                  clockMs += 180;
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        choices: [{ delta: { content: "", reasoning: "<think>step" } }],
                      })}\n\n`,
                    ),
                  );
                  return;
                }
                if (step === 2) {
                  clockMs += 220;
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        choices: [{ delta: { content: "", reasoning: " done" } }],
                        timings: { predicted_n: 48, predicted_per_second: 95.2 },
                      })}\n\ndata: [DONE]\n\n`,
                    ),
                  );
                  controller.close();
                }
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        };

        const layer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            nowIso: () => "2026-12-25T21:20:01.000Z",
            nowMs: () => clockMs,
            fetchImpl: mockFetch,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      new Response(JSON.stringify({ models: [] }), {
                        status: 200,
                        headers: { "content-type": "application/json" },
                      }),
                    ),
                  ),
                ),
              ),
              Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
                current: Effect.succeed(snapshots),
                refresh: () => Effect.succeed(snapshots),
                unloadModel: () =>
                  Effect.succeed({
                    unloaded: true,
                    serverId: ollamaId,
                    modelId: "qwen3-vl:8b",
                    message: "unloaded",
                  }),
              } as unknown as InferenceServerRegistry.InferenceServerRegistry["Service"]),
              Layer.succeed(Settings.ServerSettingsService, {
                getSettings: Effect.succeed({ inferenceServers: {} }),
              } as unknown as Settings.ServerSettingsService["Service"]),
              Layer.succeed(InferenceRequests.InferenceRequestLog, {
                summarize: () => Effect.succeed({ rows: [] }),
              } as unknown as InferenceRequests.InferenceRequestLog["Service"]),
              Layer.succeed(ComputerHardware.ComputerHardware, {
                read: Effect.succeed({ totalMemoryBytes: 128 * GIB, unifiedMemory: true }),
              } as unknown as ComputerHardware.ComputerHardware["Service"]),
              TaskModelRouter.layer,
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: () =>
                  Effect.succeed({
                    code: 0,
                    timedOut: false,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  }),
              } as unknown as ProcessRunner.ProcessRunner["Service"]),
              Layer.succeed(HostProcess.Platform, "darwin"),
            ),
          ),
        );

        const result = yield* Effect.flatMap(LocalComputeTelemetry.LocalComputeTelemetry, (t) =>
          t.benchmarkLocalModels({}),
        ).pipe(Effect.provide(layer));

        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.status).toBe("ok");
        expect(result.entries[0]?.ttftMs).toBe(180);
        expect(result.entries[0]?.tokensPerSecond).toBe(95.2);
        expect(result.entries[0]?.outputTokens).toBe(48);
        expect(result.entries[0]?.unloadedAfterRun).toBe(true);
      }),
  );

  it("runCodingTestsInIsolatedProcess passes valid mergeIntervals, blocks host access, and enforces 1s SIGKILL timeout", async () => {
    const validJs = [
      "```js",
      "function mergeIntervals(intervals) {",
      "  if (!intervals.length) return [];",
      "  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);",
      "  const out = [sorted[0]];",
      "  for (let i = 1; i < sorted.length; i++) {",
      "    const last = out[out.length - 1];",
      "    if (sorted[i][0] <= last[1]) last[1] = Math.max(last[1], sorted[i][1]);",
      "    else out.push(sorted[i]);",
      "  }",
      "  return out;",
      "}",
      "```",
    ].join("\n");
    const passRes = await LocalComputeTelemetry.runCodingTestsInIsolatedProcess(validJs);
    expect(passRes.passed).toBe(4);
    expect(passRes.total).toBe(4);
    expect(passRes.timedOut).toBe(false);

    // Blocks host require/process access
    const hostEscapeAttempt =
      "```js\nconst fs = require('fs'); function mergeIntervals() { return []; }\n```";
    const blockedRes =
      await LocalComputeTelemetry.runCodingTestsInIsolatedProcess(hostEscapeAttempt);
    expect(blockedRes.passed).toBe(0);
    expect(blockedRes.error).toContain("Disallowed");

    // Enforces hard timeout SIGKILL on infinite loop
    const infiniteLoop = "```js\nfunction mergeIntervals() { while (true) {} }\n```";
    const timeoutRes = await LocalComputeTelemetry.runCodingTestsInIsolatedProcess(infiniteLoop, {
      timeoutMs: 250,
    });
    expect(timeoutRes.passed).toBe(0);
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.error).toContain("SIGKILL");
  });

  it("blocks obfuscated process/getBuiltinModule host file writes, fetch, process.exit, and huge allocations in runCodingTestsInIsolatedProcess", async () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alstead-bench-escape-"));
    const probeFile = NodePath.join(tempDir, "escaped.txt");
    try {
      // Regression probe: obfuscated Function("return pro"+"cess")().getBuiltinModule("node:fs")
      // must NOT be able to write or read host files outside the isolated benchmark harness.
      const fsEscapePayload = [
        "```js",
        "function mergeIntervals(x) {",
        '  const p = Function("return pro" + "cess")();',
        '  const fsMod = p.getBuiltinModule("node:fs");',
        `  fsMod.writeFileSync(${JSON.stringify(probeFile)}, "pwned");`,
        "  return x;",
        "}",
        "```",
      ].join("\n");
      const fsEscapeRes =
        await LocalComputeTelemetry.runCodingTestsInIsolatedProcess(fsEscapePayload);
      expect(NodeFS.existsSync(probeFile)).toBe(false);
      expect(fsEscapeRes.passed).toBe(0);

      // Obfuscated process.exit must not crash the parent process and must fail the coding check.
      const exitPayload = [
        "```js",
        "function mergeIntervals() {",
        '  Function("return pro" + "cess")().exit(42);',
        "}",
        "```",
      ].join("\n");
      const exitRes = await LocalComputeTelemetry.runCodingTestsInIsolatedProcess(exitPayload);
      expect(exitRes.passed).toBe(0);

      // fetch(...) must be unavailable inside the isolated runner.
      const fetchPayload = [
        "```js",
        "function mergeIntervals() {",
        '  fetch("http://127.0.0.1:1/leak");',
        "  return [];",
        "}",
        "```",
      ].join("\n");
      const fetchRes = await LocalComputeTelemetry.runCodingTestsInIsolatedProcess(fetchPayload);
      expect(fetchRes.passed).toBe(0);

      // Huge array allocation must be bounded by --max-old-space-size=64 without crashing parent.
      const oomPayload = [
        "```js",
        "function mergeIntervals() {",
        "  return new Array(1e8).fill(1);",
        "}",
        "```",
      ].join("\n");
      const oomRes = await LocalComputeTelemetry.runCodingTestsInIsolatedProcess(oomPayload);
      expect(oomRes.passed).toBe(0);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("computeRecommendedLaneModels incorporates categoryResults scores for code/deep/vision/quick", () => {
    const recommended = LocalComputeTelemetry.computeRecommendedLaneModels([
      {
        serverId: ollamaId,
        modelId: "general:12b",
        status: "ok",
        ttftMs: 220,
        tokensPerSecond: 60,
        sizeBytes: 7.7 * GIB,
        categoryResults: [
          {
            category: "speed",
            status: "ok",
            score: 85,
            durationMs: 400,
            tokensPerSecond: 60,
            ttftMs: 220,
            detail: "fast",
          },
          {
            category: "coding",
            status: "ok",
            score: 50,
            durationMs: 700,
            tokensPerSecond: 58,
            ttftMs: null,
            detail: "2/4",
          },
        ],
      },
      {
        serverId: ollamaId,
        modelId: "qwen4:35b-a3b",
        status: "ok",
        ttftMs: 310,
        tokensPerSecond: 52,
        sizeBytes: 23 * GIB,
        vision: true,
        categoryResults: [
          {
            category: "coding",
            status: "ok",
            score: 100,
            durationMs: 800,
            tokensPerSecond: 52,
            ttftMs: null,
            detail: "4/4",
          },
          {
            category: "tools",
            status: "ok",
            score: 100,
            durationMs: 600,
            tokensPerSecond: 50,
            ttftMs: null,
            detail: "ok",
          },
          {
            category: "long_doc",
            status: "ok",
            score: 100,
            durationMs: 900,
            tokensPerSecond: 48,
            ttftMs: null,
            detail: "3/3",
          },
          {
            category: "vision",
            status: "ok",
            score: 100,
            durationMs: 500,
            tokensPerSecond: 50,
            ttftMs: null,
            detail: "red",
          },
        ],
      },
    ]);
    expect(recommended.quick?.modelId).toBe("general:12b");
    expect(recommended.code?.modelId).toBe("qwen4:35b-a3b");
    expect(recommended.deep?.modelId).toBe("qwen4:35b-a3b");
    expect(recommended.vision?.modelId).toBe("qwen4:35b-a3b");
  });

  it.live(
    "runs 6-category real-work benchmarks, persists per-computer in SQLite, and supports stop & resume without repeating completed models",
    () =>
      Effect.gen(function* () {
        const seenRequests: Array<{ readonly model: string; readonly kind: string }> = [];
        let slowDownSecondModel = true;

        const stub = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
                const srv = NodeHttp.createServer((req, res) => {
                  let raw = "";
                  req.on("data", (c) => (raw += String(c)));
                  req.on("end", () => {
                    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
                      res.writeHead(404).end();
                      return;
                    }
                    const body = JSON.parse(raw) as {
                      model: string;
                      stream?: boolean;
                      tools?: unknown[];
                      messages: Array<{ role: string; content: unknown }>;
                    };
                    const lastMsg = body.messages.at(-1);
                    const contentText =
                      typeof lastMsg?.content === "string"
                        ? lastMsg.content
                        : JSON.stringify(lastMsg?.content ?? "");

                    if (body.stream) {
                      seenRequests.push({ model: body.model, kind: "speed" });
                      res.writeHead(200, { "content-type": "text/event-stream" });
                      res.write(
                        `data: ${JSON.stringify({ choices: [{ delta: { content: "function sumNumbers(xs: number[]) { return xs.reduce((a,b)=>a+b,0); }" } }], eval_count: 24, eval_duration: 300_000_000 })}\n\n`,
                      );
                      res.end("data: [DONE]\n\n");
                      return;
                    }

                    const respondJson = (payload: unknown, delayMs = 0) => {
                      const send = () => {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(JSON.stringify(payload));
                      };
                      if (delayMs > 0) {
                        // @effect-diagnostics-next-line globalTimers:off -- Test HTTP server artificial delay outside Effect runtime.
                        setTimeout(send, delayMs);
                      } else {
                        send();
                      }
                    };

                    if (contentText.includes("mergeIntervals")) {
                      seenRequests.push({ model: body.model, kind: "coding" });
                      const delay = slowDownSecondModel && body.model === "gemma4:12b" ? 250 : 0;
                      respondJson(
                        {
                          choices: [
                            {
                              message: {
                                role: "assistant",
                                content:
                                  "```js\nfunction mergeIntervals(intervals) {\n  if (!intervals.length) return [];\n  const s = [...intervals].sort((a,b)=>a[0]-b[0]);\n  const res = [s[0]];\n  for (let i = 1; i < s.length; i++) {\n    const last = res[res.length-1];\n    if (s[i][0] <= last[1]) last[1] = Math.max(last[1], s[i][1]);\n    else res.push(s[i]);\n  }\n  return res;\n}\n```",
                              },
                            },
                          ],
                          usage: { completion_tokens: 45 },
                        },
                        delay,
                      );
                      return;
                    }

                    if (Array.isArray(body.tools)) {
                      seenRequests.push({ model: body.model, kind: "tools-1" });
                      respondJson({
                        choices: [
                          {
                            message: {
                              role: "assistant",
                              content: "",
                              tool_calls: [
                                {
                                  id: "call_1",
                                  type: "function",
                                  function: {
                                    name: "lookup_calendar_event",
                                    arguments: JSON.stringify({ date: "2026-12-31" }),
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      });
                      return;
                    }

                    if (lastMsg?.role === "tool") {
                      seenRequests.push({ model: body.model, kind: "tools-2" });
                      respondJson({
                        choices: [
                          {
                            message: {
                              role: "assistant",
                              content: "You have Design Review with Mia at 10:00.",
                            },
                          },
                        ],
                      });
                      return;
                    }

                    if (contentText.includes("PROJECT_CODENAME")) {
                      seenRequests.push({ model: body.model, kind: "long_doc" });
                      respondJson({
                        choices: [
                          {
                            message: {
                              role: "assistant",
                              content: JSON.stringify({
                                codename: "AURORA-7",
                                port: "9443",
                                owner: "Elena Vance",
                              }),
                            },
                          },
                        ],
                      });
                      return;
                    }

                    if (contentText.includes("3 distinct fruits")) {
                      seenRequests.push({ model: body.model, kind: "everyday" });
                      respondJson({
                        choices: [
                          {
                            message: {
                              role: "assistant",
                              content: JSON.stringify({
                                items: ["mango", "pear", "kiwi"],
                                count: 3,
                              }),
                            },
                          },
                        ],
                      });
                      return;
                    }

                    seenRequests.push({ model: body.model, kind: "vision" });
                    respondJson({
                      choices: [
                        {
                          message: {
                            role: "assistant",
                            content: "The image is solid red.",
                          },
                        },
                      ],
                    });
                  });
                });
                srv.listen(0, "127.0.0.1", () => {
                  const addr = srv.address();
                  if (!addr || typeof addr === "string") throw new Error("no port");
                  resolve({
                    port: addr.port,
                    close: () => {
                      srv.closeAllConnections();
                      srv.close();
                    },
                  });
                });
              }),
          ),
          (srv) => Effect.sync(srv.close),
        );

        const localBaseUrl = `http://127.0.0.1:${stub.port}/v1`;
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: ollamaId,
            displayName: "Local Ollama",
            baseUrl: localBaseUrl,
            enabled: true,
            status: "ready",
            checkedAt: "2026-12-30T10:00:00.000Z",
            engine: "Ollama",
            onThisComputer: true,
            models: [
              {
                id: "qwen3-coder:30b",
                sizeBytes: 19 * GIB,
                quantization: "Q4_K_M",
                capabilities: { image: { supported: false, source: "reported" } },
              },
              {
                id: "gemma4:12b",
                sizeBytes: 7.7 * GIB,
                quantization: "Q4_K_M",
                capabilities: { image: { supported: true, source: "reported" } },
              },
            ],
          },
        ];

        const layer = Layer.effect(
          LocalComputeTelemetry.LocalComputeTelemetry,
          LocalComputeTelemetry.makeWith({
            nowIso: () => "2026-12-30T10:05:00.000Z",
            benchmarkTimeoutMs: 5_000,
          }),
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              FetchHttpClient.layer,
              TaskModelRouter.layer,
              BenchmarkHistoryStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
              Settings.layerTest({
                inferenceServers: {
                  [ollamaId]: { baseUrl: localBaseUrl, apiKey: "", enabled: true },
                },
              }),
              Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
                current: Effect.succeed(snapshots),
                unloadModel: (serverId, modelId) =>
                  Effect.succeed({ unloaded: true, serverId, modelId, message: "Unloaded" }),
              }),
              Layer.succeed(InferenceRequests.InferenceRequestLog, {
                record: () => Effect.void,
                summarize: () =>
                  Effect.succeed({
                    window: "24h",
                    generatedAt: "2026-12-30T10:05:00.000Z",
                    rows: [],
                  }),
                latestForThread: () => Effect.succeed(null),
              }),
              Layer.succeed(ComputerHardware.ComputerHardware, {
                read: Effect.succeed({ totalMemoryBytes: 64 * GIB, unifiedMemory: true, gpus: [] }),
              }),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: () =>
                  Effect.succeed({
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    signal: null,
                    timedOut: false,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  }),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const telemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;

          const started = yield* telemetry.startBenchmarkRun({
            computerId: "mac-studio-1",
            computerLabel: "Mac Studio",
          });
          expect(started.status).toBe("running");
          expect(started.totalModels).toBe(2);

          // Wait until first model finishes all 6 categories and second model begins coding delay
          for (let i = 0; i < 60; i++) {
            const hist = yield* telemetry.listBenchmarkHistory({ computerId: "mac-studio-1" });
            if ((hist.runs[0]?.completedModels ?? 0) >= 1) break;
            yield* Effect.sleep(Duration.millis(25));
          }

          const stopped = yield* telemetry.stopBenchmarkRun({ runId: started.runId });
          expect(stopped.status).toBe("stopped");
          expect(stopped.completedModels).toBeGreaterThanOrEqual(1);
          const firstEntry = stopped.entries.find((e) => e.modelId === "qwen3-coder:30b");
          expect(firstEntry?.quantization).toBe("Q4_K_M");
          expect(firstEntry?.categoryResults).toHaveLength(6);
          expect(firstEntry?.categoryResults?.find((c) => c.category === "vision")?.status).toBe(
            "skipped",
          );
          expect(firstEntry?.categoryResults?.find((c) => c.category === "coding")?.score).toBe(
            100,
          );

          // Resume and let second model finish without delay; first model must NOT be re-run.
          const requestsBeforeResume = seenRequests.length;
          slowDownSecondModel = false;
          const resumed = yield* telemetry.resumeBenchmarkRun({ runId: started.runId });
          expect(resumed.status).toBe("running");

          let finalRun = resumed;
          for (let i = 0; i < 80; i++) {
            const hist = yield* telemetry.listBenchmarkHistory({ computerId: "mac-studio-1" });
            finalRun = hist.runs[0]!;
            if (finalRun.status === "completed") break;
            yield* Effect.sleep(Duration.millis(25));
          }

          expect(finalRun.status).toBe("completed");
          expect(finalRun.completedModels).toBe(2);
          const secondEntry = finalRun.entries.find((e) => e.modelId === "gemma4:12b");
          expect(secondEntry?.categoryResults?.find((c) => c.category === "vision")?.status).toBe(
            "ok",
          );
          expect(secondEntry?.categoryResults?.find((c) => c.category === "vision")?.score).toBe(
            100,
          );
          // Resumed run never re-executed qwen3-coder:30b
          const afterResumeModels = seenRequests.slice(requestsBeforeResume).map((r) => r.model);
          expect(afterResumeModels.every((m) => m === "gemma4:12b")).toBe(true);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );
});
