// @effect-diagnostics nodeBuiltinImport:off - Discovery runs against real loopback HTTP stubs of model servers.
import * as NodeHttp from "node:http";

import { describe, expect, it } from "@effect/vitest";
import { InferenceServerId } from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as InferenceDiscovery from "./InferenceDiscovery.ts";

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
}
interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

const stubServer = (serve: (method: string, path: string) => Reply, host = "127.0.0.1") =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly port: number; readonly seen: Array<Seen>; close: () => void }>(
          (resolve) => {
            const seen: Array<Seen> = [];
            const server = NodeHttp.createServer((incoming, response) => {
              incoming.resume();
              incoming.on("end", () => {
                const method = incoming.method ?? "GET";
                const path = incoming.url ?? "/";
                seen.push({ method, path, authorization: incoming.headers.authorization });
                const reply = serve(method, path);
                response.writeHead(reply.status, {
                  "content-type": "application/json",
                  ...reply.headers,
                });
                response.end(JSON.stringify(reply.body ?? {}));
              });
            });
            server.listen(0, host, () => {
              const address = server.address();
              if (address === null || typeof address === "string") throw new Error("no port");
              resolve({
                port: address.port,
                seen,
                close: () => {
                  server.closeAllConnections();
                  server.close();
                },
              });
            });
          },
        ),
    ),
    (server) => Effect.sync(server.close),
  );

/** A model server: lists `models`, routes chat completions, and has no responses route. */
const modelServer = (models: ReadonlyArray<Record<string, unknown>>, host?: string) =>
  stubServer((method, path) => {
    if (method === "GET" && path === "/v1/models") return { status: 200, body: { data: models } };
    if (method === "POST" && path === "/v1/chat/completions") return { status: 400 };
    return { status: 404 };
  }, host);

/** Accepts connections and never answers, like a port a firewall rule leaves hanging. */
const silentServer = Effect.gen(function* () {
  const asked = yield* Deferred.make<void>();
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer(() => Deferred.doneUnsafe(asked, Exit.void));
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") return yield* Effect.die("no port");
  return { port: address.port, asked };
});

/** CI runners have IPv6 loopback; some sandboxes do not. */
const ipv6Loopback = await new Promise<boolean>((resolve) => {
  const probe = NodeHttp.createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "::1", () => probe.close(() => resolve(true)));
});

/** `/proc/net/tcp` listing each port as listening on 127.0.0.1. */
const procTable = (ports: ReadonlyArray<number>) =>
  [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    ...ports.map(
      (port, index) =>
        `   ${index}: 0100007F:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${1000 + index} 1 0000000000000000 100 0 0 10 0`,
    ),
  ].join("\n");

const lsofMissing = Layer.succeed(ProcessRunner.ProcessRunner, {
  run: (input) =>
    Effect.fail(
      new ProcessRunner.ProcessSpawnError({
        command: input.command,
        argumentCount: input.args.length,
        cwd: input.cwd,
        cause: PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: "lsof is not installed in the test environment",
        }),
      }),
    ),
});

const discover = (input: {
  readonly wellKnownPorts: ReadonlyArray<number>;
  /** Ports `/proc/net/tcp` lists; undefined when it cannot be read. */
  readonly listening?: ReadonlyArray<number>;
  readonly scanArbitraryPorts?: boolean;
  readonly inferenceServers?: Record<string, { baseUrl: string; apiKey: string; enabled: boolean }>;
}) =>
  Effect.gen(function* () {
    const discovery = yield* InferenceDiscovery.InferenceDiscovery;
    return yield* discovery.discover(
      input.scanArbitraryPorts === undefined
        ? undefined
        : { scanArbitraryPorts: input.scanArbitraryPorts },
    );
  }).pipe(
    Effect.provide(
      Layer.effect(
        InferenceDiscovery.InferenceDiscovery,
        InferenceDiscovery.makeWith({ wellKnownPorts: input.wellKnownPorts }),
      ).pipe(
        Layer.provide([
          FetchHttpClient.layer,
          ServerSettings.layerTest({ inferenceServers: input.inferenceServers ?? {} }),
          lsofMissing,
          Layer.succeed(HostProcess.Platform, "linux"),
          FileSystem.layerNoop({
            readFileString: (path) =>
              path === "/proc/net/tcp" && input.listening !== undefined
                ? Effect.succeed(procTable(input.listening))
                : Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "readFileString",
                      pathOrDescriptor: path,
                    }),
                  ),
          }),
        ]),
      ),
    ),
  );

describe("InferenceDiscovery", () => {
  it.effect("finds a model server on a well-known port without sending the saved key", () =>
    Effect.gen(function* () {
      const server = yield* modelServer([{ id: "qwen3", owned_by: "vllm", max_model_len: 32768 }]);
      const result = yield* discover({
        wellKnownPorts: [server.port],
        inferenceServers: {
          rtx: {
            baseUrl: `http://127.0.0.1:${server.port}/v1/`,
            apiKey: "sk-saved",
            enabled: true,
          },
        },
      });
      expect(result).toEqual({
        servers: [
          {
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            engine: "vLLM",
            models: [{ id: "qwen3", servedContextWindow: 32768 }],
            apiProtocols: ["chat-completions"],
            registeredServerId: InferenceServerId.make("rtx"),
          },
        ],
        searchedListeningPorts: false,
      });
      expect(server.seen.every((request) => request.authorization === undefined)).toBe(true);
    }),
  );

  it.effect(
    "asks the loopback address, not localhost, and matches a server registered by name",
    () =>
      Effect.gen(function* () {
        const server = yield* modelServer([{ id: "glm" }]);
        const result = yield* discover({
          wellKnownPorts: [server.port],
          inferenceServers: {
            box: { baseUrl: `http://LOCALHOST:${server.port}/v1`, apiKey: "", enabled: true },
          },
        });
        expect(
          result.servers.map(({ baseUrl, registeredServerId }) => [baseUrl, registeredServerId]),
        ).toEqual([[`http://127.0.0.1:${server.port}/v1`, InferenceServerId.make("box")]]);
        expect(server.seen.map(({ path }) => path)).toContain("/v1/models");
      }),
  );

  it.effect.skipIf(!ipv6Loopback)("finds a server listening on IPv6 loopback alone", () =>
    Effect.gen(function* () {
      const server = yield* modelServer([{ id: "glm" }], "::1");
      const result = yield* discover({ wellKnownPorts: [server.port] });
      expect(result.servers.map(({ baseUrl }) => baseUrl)).toEqual([
        `http://[::1]:${server.port}/v1`,
      ]);
    }),
  );

  it.effect(
    "names Ollama by its own model list and does not falsely mark HTTP 400 on /v1/responses as supported",
    () =>
      Effect.gen(function* () {
        const server = yield* stubServer((method, path) =>
          path === "/v1/models"
            ? { status: 200, body: { data: [{ id: "llama3.2", owned_by: "library" }] } }
            : path === "/api/tags"
              ? { status: 200, body: { models: [{ name: "llama3.2" }] } }
              : { status: method === "POST" ? 400 : 404 },
        );
        const result = yield* discover({ wellKnownPorts: [server.port] });
        expect(
          result.servers.map(({ engine, apiProtocols }) => ({ engine, apiProtocols })),
        ).toEqual([{ engine: "Ollama", apiProtocols: ["chat-completions"] }]);
      }),
  );

  it.effect("reads each Ollama model's size, window and KV cache layout", () =>
    Effect.gen(function* () {
      const server = yield* stubServer((method, path) =>
        path === "/v1/models"
          ? { status: 200, body: { data: [{ id: "qwen3:8b", owned_by: "library" }] } }
          : path === "/api/tags"
            ? {
                status: 200,
                body: {
                  models: [
                    {
                      name: "qwen3:8b",
                      size: 5_225_376_047,
                      details: { quantization_level: "Q4_K_M" },
                    },
                  ],
                },
              }
            : method === "POST" && path === "/api/show"
              ? {
                  status: 200,
                  body: {
                    parameters: "num_ctx 32768",
                    model_info: {
                      "general.architecture": "qwen3",
                      "qwen3.context_length": 40960,
                      "qwen3.block_count": 36,
                      "qwen3.attention.head_count_kv": 8,
                      "qwen3.attention.key_length": 128,
                      "qwen3.attention.value_length": 128,
                    },
                  },
                }
              : { status: method === "POST" ? 400 : 404 },
      );
      const result = yield* discover({ wellKnownPorts: [server.port] });
      expect(result.servers[0]?.models).toEqual([
        {
          id: "qwen3:8b",
          servedContextWindow: 32768,
          trainedContextWindow: 40960,
          kvCacheBytesPerToken: 36 * 8 * 256 * 2,
          sizeBytes: 5_225_376_047,
          quantization: "Q4_K_M",
        },
      ]);
    }),
  );

  it.effect("lists Ollama with its sizes when /api/show is too slow to wait for", () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 16 }, (_, index) => `model-${index}:latest`);
      const showAsked = yield* Deferred.make<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ readonly port: number; close: () => void }>((resolve) => {
              const ollama = NodeHttp.createServer((incoming, response) => {
                incoming.resume();
                incoming.on("end", () => {
                  const path = incoming.url ?? "/";
                  // Ollama busy: every /api/show hangs.
                  if (path === "/api/show") return Deferred.doneUnsafe(showAsked, Exit.void);
                  response.writeHead(path === "/v1/models" || path === "/api/tags" ? 200 : 404, {
                    "content-type": "application/json",
                  });
                  response.end(
                    JSON.stringify(
                      path === "/v1/models"
                        ? { data: names.map((id) => ({ id, owned_by: "library" })) }
                        : { models: names.map((name) => ({ name, size: 1_000_000_000 })) },
                    ),
                  );
                });
              });
              ollama.listen(0, "127.0.0.1", () => {
                const address = ollama.address();
                if (address === null || typeof address === "string") throw new Error("no port");
                resolve({
                  port: address.port,
                  close: () => {
                    ollama.closeAllConnections();
                    ollama.close();
                  },
                });
              });
            }),
        ),
        (server) => Effect.sync(server.close),
      );
      const search = yield* discover({ wellKnownPorts: [server.port] }).pipe(Effect.forkChild);
      yield* Deferred.await(showAsked);
      yield* TestClock.adjust(Duration.seconds(2));
      const result = yield* Fiber.join(search);
      expect(result.servers[0]?.engine).toBe("Ollama");
      expect(result.servers[0]?.models).toHaveLength(16);
      expect(result.servers[0]?.models[0]).toEqual({
        id: "model-0:latest",
        sizeBytes: 1_000_000_000,
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "skips arbitrary listening ports by default so unrelated local/Docker ports are never probed",
    () =>
      Effect.gen(function* () {
        const arbitraryModelServer = yield* modelServer([{ id: "glm" }]);
        const unrelatedService = yield* stubServer(() => ({ status: 200, body: { ok: true } }));
        const result = yield* discover({
          wellKnownPorts: [],
          listening: [arbitraryModelServer.port, unrelatedService.port],
        });
        expect(result.searchedListeningPorts).toBe(false);
        expect(result.servers).toEqual([]);
        expect(arbitraryModelServer.seen).toEqual([]);
        expect(unrelatedService.seen).toEqual([]);
      }),
  );

  it.effect("tries this computer's listening ports only when scanArbitraryPorts is opted in", () =>
    Effect.gen(function* () {
      const listed = yield* modelServer([{ id: "glm" }]);
      const locked = yield* stubServer(() => ({ status: 401 }));
      const empty = yield* modelServer([]);
      const notAModelServer = yield* stubServer(() => ({ status: 404 }));
      const result = yield* discover({
        wellKnownPorts: [],
        listening: [locked.port, notAModelServer.port, empty.port, listed.port, 80],
        scanArbitraryPorts: true,
      });
      expect(result.searchedListeningPorts).toBe(true);
      expect(result.servers.map((server) => [server.baseUrl, server.needsKey])).toEqual([
        [`http://127.0.0.1:${listed.port}/v1`, undefined],
        [`http://127.0.0.1:${empty.port}/v1`, undefined],
        [`http://127.0.0.1:${locked.port}/v1`, true],
      ]);
      // A port that is not a model server gets the one listing request and nothing more.
      expect(notAModelServer.seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /v1/models",
      ]);
      // One listing no models gets nothing POSTed to it.
      expect(empty.seen.every(({ method }) => method === "GET")).toBe(true);
    }),
  );

  it.effect("gives up on a port that never answers instead of waiting for it", () =>
    Effect.gen(function* () {
      const silent = yield* silentServer;
      const search = yield* discover({ wellKnownPorts: [silent.port] }).pipe(Effect.forkChild);
      yield* Deferred.await(silent.asked);
      yield* TestClock.adjust(Duration.millis(1500));
      expect(yield* Fiber.join(search)).toEqual({ servers: [], searchedListeningPorts: false });
    }),
  );

  it.effect("does not follow a redirect away from the port it asked", () =>
    Effect.gen(function* () {
      const target = yield* modelServer([{ id: "glm" }]);
      const redirecting = yield* stubServer(() => ({
        status: 302,
        headers: { location: `http://localhost:${target.port}/v1/models` },
      }));
      const result = yield* discover({ wellKnownPorts: [redirecting.port] });
      expect(result.servers).toEqual([]);
      expect(target.seen).toEqual([]);
    }),
  );

  it.effect("identifies MLX loopback servers via owned_by: 'mlx' (P2)", () =>
    Effect.gen(function* () {
      const mlxServer = yield* modelServer([
        { id: "mlx-community/Qwen3-8B-4bit", owned_by: "mlx" },
      ]);
      const result = yield* discover({ wellKnownPorts: [mlxServer.port] });
      expect(result.servers).toHaveLength(1);
      expect(result.servers[0]?.engine).toBe("MLX");
    }),
  );

  it.effect(
    "coalesces concurrent discover() calls via short-TTL single-flight cache and backs off unreachable ports",
    () =>
      Effect.gen(function* () {
        let modelHits = 0;
        const liveServer = yield* stubServer((method, path) => {
          if (method === "GET" && path === "/v1/models") {
            modelHits += 1;
            return {
              status: 200,
              body: { data: [{ id: "qwen3:8b", owned_by: "mlx" }] },
            };
          }
          if (method === "POST" && path === "/v1/chat/completions") {
            return { status: 400 };
          }
          return { status: 404 };
        });

        const discovery = yield* InferenceDiscovery.makeWith({
          wellKnownPorts: [liveServer.port],
          cacheTtlMs: 3_000,
          negativeCacheTtlMs: 10_000,
        }).pipe(
          Effect.provide([
            FetchHttpClient.layer,
            ServerSettings.layerTest({ inferenceServers: {} }),
            Layer.mock(ProcessRunner.ProcessRunner)({}),
            FileSystem.layerNoop({}),
            Layer.succeed(HostProcess.Platform, "darwin"),
          ]),
        );

        // Concurrent calls coalesce into a single probe pass
        const [first, second, third] = yield* Effect.all(
          [discovery.discover(), discovery.discover(), discovery.discover()],
          { concurrency: "unbounded" },
        );
        expect(first.servers).toHaveLength(1);
        expect(second.servers).toHaveLength(1);
        expect(third.servers).toHaveLength(1);
        expect(modelHits).toBe(1);

        // Call within TTL hits cache without re-probing
        const cached = yield* discovery.discover();
        expect(cached.servers).toHaveLength(1);
        expect(modelHits).toBe(1);

        // Advance TestClock past cacheTtlMs (3s) -> probes live server again
        yield* TestClock.adjust("4 seconds");
        const refreshed = yield* discovery.discover();
        expect(refreshed.servers).toHaveLength(1);
        expect(modelHits).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "wakes waiting follower fibers cleanly without deadlock when the single-flight leader fiber is interrupted",
    () =>
      Effect.gen(function* () {
        const leaderStarted = yield* Deferred.make<void>();
        const releaseFirstProbe = yield* Deferred.make<void>();
        let probeAttempt = 0;

        const mockClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("/v1/models")) {
              probeAttempt += 1;
              if (probeAttempt === 1) {
                yield* Deferred.succeed(leaderStarted, undefined);
                // Block leader until interrupted
                yield* Deferred.await(releaseFirstProbe);
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ data: [{ id: "qwen3:8b", owned_by: "library" }] }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
          }),
        );

        const discovery = yield* InferenceDiscovery.makeWith({
          wellKnownPorts: [11434],
          cacheTtlMs: 3_000,
          negativeCacheTtlMs: 10_000,
        }).pipe(
          Effect.provide([
            Layer.succeed(HttpClient.HttpClient, mockClient),
            ServerSettings.layerTest({ inferenceServers: {} }),
            Layer.mock(ProcessRunner.ProcessRunner)({}),
            FileSystem.layerNoop({}),
            Layer.succeed(HostProcess.Platform, "darwin"),
          ]),
        );

        const leaderFiber = yield* discovery.discover().pipe(Effect.forkChild);
        yield* Deferred.await(leaderStarted);
        const followerFiber = yield* discovery.discover().pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        // Interrupt the leader mid-flight: follower MUST wake, take over, and succeed without hanging!
        yield* Fiber.interrupt(leaderFiber);
        const followerResult = yield* Fiber.join(followerFiber);
        expect(followerResult.servers).toHaveLength(1);
        expect(followerResult.servers[0]?.models[0]?.id).toBe("qwen3:8b");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "negative-caches unreachable loopback ports and skips re-probing until negativeCacheTtlMs expires",
    () =>
      Effect.gen(function* () {
        let unreachableAttempts = 0;
        const mockClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.includes(":19999/")) {
              unreachableAttempts += 1;
              return yield* new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: Object.assign(new Error("connect ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                }),
              });
            }
            return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
          }),
        );

        const discovery = yield* InferenceDiscovery.makeWith({
          wellKnownPorts: [19999],
          cacheTtlMs: 0, // disable result cache so only negative-port cache is under test
          negativeCacheTtlMs: 10_000,
        }).pipe(
          Effect.provide([
            Layer.succeed(HttpClient.HttpClient, mockClient),
            ServerSettings.layerTest({ inferenceServers: {} }),
            Layer.mock(ProcessRunner.ProcessRunner)({}),
            FileSystem.layerNoop({}),
            Layer.succeed(HostProcess.Platform, "darwin"),
          ]),
        );

        // 1st discover probes unreachable port 19999 and negative-caches it
        const first = yield* discovery.discover();
        expect(first.servers).toEqual([]);
        const attemptsAfterFirst = unreachableAttempts;
        expect(attemptsAfterFirst).toBeGreaterThan(0);

        // 2nd discover within 10s negativeCacheTtlMs skips probing port 19999 completely
        const second = yield* discovery.discover();
        expect(second.servers).toEqual([]);
        expect(unreachableAttempts).toBe(attemptsAfterFirst);

        // Advance TestClock past 10s -> port 19999 is probed again
        yield* TestClock.adjust("11 seconds");
        const third = yield* discovery.discover();
        expect(third.servers).toEqual([]);
        expect(unreachableAttempts).toBeGreaterThan(attemptsAfterFirst);
      }).pipe(Effect.scoped),
  );
});

describe("candidatePorts", () => {
  it("keeps well-known ports first and chosen listening ports before OS-assigned ones", () => {
    expect(
      InferenceDiscovery.candidatePorts([11434, 8080], [80, 50000, 8080, 3000, 1024, 3000]),
    ).toEqual([11434, 8080, 1024, 3000, 50000]);
  });

  it("caps listening ports, dropping OS-assigned ones first", () => {
    const chosen = Array.from({ length: 60 }, (_, index) => 2000 + index);
    const ports = InferenceDiscovery.candidatePorts([], [40000, ...chosen]);
    expect(ports).toHaveLength(48);
    expect(ports).not.toContain(40000);
  });
});

describe("thisComputerBase", () => {
  it("reads loopback and this computer's own name as localhost, and nothing else", () => {
    expect(InferenceDiscovery.thisComputerBase("http://127.0.0.1:1234/v1/", "rtx")).toBe(
      "http://localhost:1234/v1",
    );
    expect(InferenceDiscovery.thisComputerBase("http://RTX.lan:8080/v1", "rtx.lan")).toBe(
      "http://localhost:8080/v1",
    );
    expect(InferenceDiscovery.thisComputerBase("http://rtx:8080/v1", "other")).toBeUndefined();
    expect(InferenceDiscovery.thisComputerBase("https://localhost:8080/v1", "rtx")).toBeUndefined();
  });
});
