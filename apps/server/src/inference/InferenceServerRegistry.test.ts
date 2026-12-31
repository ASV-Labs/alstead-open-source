// @effect-diagnostics nodeBuiltinImport:off - Probes run against real loopback HTTP stubs of model servers.
import * as NodeHttp from "node:http";

import { describe, expect, it } from "@effect/vitest";
import {
  type InferenceServerConfig,
  InferenceServerId,
  type InferenceServerSnapshot,
  InferenceServerSnapshots,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Settings from "../serverSettings.ts";
import * as InferenceImageVerdicts from "./InferenceImageVerdicts.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

type Reply = { readonly status?: number; readonly json?: unknown; readonly text?: string } & {
  readonly headers?: Readonly<Record<string, string>>;
  /** Written one by one with no Content-Length, as a streaming server would. */
  readonly chunks?: ReadonlyArray<string>;
};

/** A real HTTP server on a loopback port that answers by path, recording every request. */
const stubServer = (route: (request: SeenRequest, port: number) => Reply | undefined) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly port: number;
          readonly seen: Array<SeenRequest>;
          close: () => void;
        }>((resolve) => {
          const seen: Array<SeenRequest> = [];
          const server = NodeHttp.createServer((incoming, response) => {
            let body = "";
            incoming.on("data", (chunk) => (body += String(chunk)));
            incoming.on("end", () => {
              const request = {
                method: incoming.method ?? "GET",
                path: incoming.url ?? "/",
                authorization: incoming.headers.authorization,
                body,
              };
              seen.push(request);
              const address = server.address();
              const reply = route(
                request,
                typeof address === "object" && address ? address.port : 0,
              );
              if (reply === undefined) {
                response.writeHead(404).end();
                return;
              }
              if (reply.chunks !== undefined) {
                response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
                for (const chunk of reply.chunks) response.write(chunk);
                response.end();
                return;
              }
              response.writeHead(reply.status ?? 200, {
                "content-type": reply.json === undefined ? "text/plain" : "application/json",
                ...reply.headers,
              });
              response.end(
                reply.json === undefined ? (reply.text ?? "") : JSON.stringify(reply.json),
              );
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") throw new Error("no port");
            resolve({
              port: address.port,
              seen,
              close: () => {
                if (!server.listening) return;
                server.closeAllConnections();
                server.close();
              },
            });
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

const rtx = InferenceServerId.make("rtx");
const encodeSnapshots = Schema.encodeUnknownEffect(InferenceServerSnapshots);
const KEY = "sk-local-secret";

const makeRegistry = (
  inferenceServers: ServerSettings["inferenceServers"],
  providerInstances: ServerSettings["providerInstances"] = {},
  verdicts: Layer.Layer<InferenceImageVerdicts.InferenceImageVerdicts> = InferenceImageVerdicts.layerMemory,
) =>
  InferenceServerRegistry.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        verdicts,
        Settings.layerTest({ inferenceServers, providerInstances }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
      ),
    ),
  );

const registered = (
  baseUrl: string,
  extra: Partial<InferenceServerConfig> = {},
): ServerSettings["inferenceServers"] => ({
  [rtx]: { baseUrl, apiKey: KEY, enabled: true, ...extra },
});

const probeOnce = (inferenceServers: ServerSettings["inferenceServers"]) =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(inferenceServers);
    const [snapshot] = yield* registry.refresh(rtx);
    return { registry, snapshot: snapshot! };
  });

describe("InferenceServerRegistry probes", () => {
  it.effect(
    "reads an OpenAI model list, served windows and vLLM load, with the key as a bearer",
    () =>
      Effect.gen(function* () {
        const server = yield* stubServer(({ path }) => {
          if (path === "/v1/models") {
            return {
              json: {
                object: "list",
                data: [
                  { id: "Qwen/Qwen3-32B", owned_by: "vllm", max_model_len: 65536 },
                  {
                    id: "gpt-oss-120b",
                    owned_by: "vllm",
                    context_length: 131072,
                    reasoning: { supported_efforts: ["low", "high", " "] },
                  },
                ],
              },
            };
          }
          if (path === "/metrics") {
            return {
              text: [
                "# HELP vllm:num_requests_running Number of requests running.",
                'vllm:num_requests_running{model_name="a"} 2',
                'vllm:num_requests_running{model_name="b"} 1',
                "vllm:num_requests_waiting 4",
              ].join("\n"),
            };
          }
          return undefined;
        });
        const { registry, snapshot } = yield* probeOnce(
          registered(`http://127.0.0.1:${server.port}/v1/`, { displayName: "Workstation" }),
        );

        expect(snapshot).toMatchObject({
          id: rtx,
          displayName: "Workstation",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          status: "ready",
          engine: "vLLM",
          load: { running: 3, waiting: 4 },
          models: [
            { id: "Qwen/Qwen3-32B", servedContextWindow: 65536 },
            { id: "gpt-oss-120b", servedContextWindow: 131072, reasoningEfforts: ["low", "high"] },
          ],
        });
        expect(server.seen.length).toBeGreaterThan(0);
        for (const request of server.seen) expect(request.authorization).toBe(`Bearer ${KEY}`);
        expect(JSON.stringify(yield* registry.current)).not.toContain(KEY);
      }).pipe(Effect.scoped),
  );

  it.effect("counts llama.cpp slots and keeps its trained window apart from the served one", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) => {
        if (path === "/v1/models") {
          return {
            json: {
              data: [{ id: "glm-4.6", owned_by: "llamacpp", meta: { n_ctx_train: 202752 } }],
            },
          };
        }
        if (path === "/slots") return { json: [{ id: 0 }, { id: 1 }] };
        if (path === "/metrics") {
          return { text: "llamacpp:requests_processing 1\nllamacpp:requests_deferred 0\n" };
        }
        return undefined;
      });
      const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));

      expect(snapshot).toMatchObject({
        status: "ready",
        engine: "llama.cpp",
        maxConcurrentRequests: 2,
        load: { running: 1, waiting: 0 },
        models: [{ id: "glm-4.6", trainedContextWindow: 202752 }],
      });
      expect(snapshot.models[0]?.servedContextWindow).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads Ollama's windows from /api/tags and /api/show, asking again only for new digests",
    () =>
      Effect.gen(function* () {
        let digest = "sha256:aaa";
        const server = yield* stubServer(({ method, path, body }) => {
          if (path === "/v1/models") {
            return {
              json: {
                object: "list",
                data: [
                  { id: "llama3.2:latest", object: "model", owned_by: "library" },
                  { id: "qwen3:8b", object: "model", owned_by: "library" },
                ],
              },
            };
          }
          if (path === "/api/tags") {
            return {
              json: {
                models: [
                  { name: "llama3.2:latest", model: "llama3.2:latest", digest },
                  { name: "qwen3:8b", model: "qwen3:8b", digest: "sha256:bbb" },
                ],
              },
            };
          }
          if (method === "POST" && path === "/api/show") {
            const model = (JSON.parse(body) as { model: string }).model;
            return model === "llama3.2:latest"
              ? {
                  json: {
                    parameters:
                      'num_ctx                        16384\nstop                           "<|eot_id|>"',
                    model_info: {
                      "general.architecture": "llama",
                      "llama.context_length": 131072,
                    },
                  },
                }
              : {
                  json: {
                    model_info: { "general.architecture": "qwen3", "qwen3.context_length": 40960 },
                  },
                };
          }
          return undefined;
        });
        const { registry, snapshot } = yield* probeOnce(
          registered(`http://127.0.0.1:${server.port}/v1`),
        );

        expect(snapshot).toMatchObject({
          status: "ready",
          engine: "Ollama",
          models: [
            { id: "llama3.2:latest", servedContextWindow: 16384, trainedContextWindow: 131072 },
            { id: "qwen3:8b", trainedContextWindow: 40960 },
          ],
        });
        // Ollama serves its default context unless num_ctx is set, so no served window is guessed.
        expect(snapshot.models[1]?.servedContextWindow).toBeUndefined();
        const shows = () => server.seen.filter((request) => request.path === "/api/show");
        const asked = shows().length;
        expect(asked).toBeGreaterThanOrEqual(2);

        yield* registry.refresh(rtx);
        expect(shows().length).toBe(asked);

        digest = "sha256:ccc";
        yield* registry.refresh(rtx);
        expect(
          shows()
            .slice(asked)
            .map((request) => JSON.parse(request.body)),
        ).toEqual([{ model: "llama3.2:latest" }]);
        for (const request of server.seen) expect(request.authorization).toBe(`Bearer ${KEY}`);
      }).pipe(Effect.scoped),
  );

  it.effect("reads Ollama's model sizes and KV cache layout, for judging what fits", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ method, path, body }) => {
        if (path === "/v1/models") {
          return {
            json: {
              data: [
                { id: "qwen3:8b", owned_by: "library" },
                { id: "qwen3-coder-next:latest", owned_by: "library" },
              ],
            },
          };
        }
        if (path === "/api/tags") {
          return {
            json: {
              models: [
                {
                  name: "qwen3:8b",
                  digest: "sha256:a3de",
                  size: 5_225_376_047,
                  details: { quantization_level: "Q4_K_M" },
                },
                { name: "qwen3-coder-next:latest", digest: "sha256:30e5", size: 51_660_000_000 },
              ],
            },
          };
        }
        if (method === "POST" && path === "/api/show") {
          const model = (JSON.parse(body) as { model: string }).model;
          return {
            json: {
              model_info:
                model === "qwen3:8b"
                  ? {
                      "general.architecture": "qwen3",
                      "qwen3.block_count": 36,
                      "qwen3.attention.head_count": 32,
                      "qwen3.attention.head_count_kv": 8,
                      "qwen3.attention.key_length": 128,
                      "qwen3.attention.value_length": 128,
                    }
                  : {
                      // A hybrid model keeps a KV cache on every fourth layer only.
                      "general.architecture": "qwen3next",
                      "qwen3next.block_count": 48,
                      "qwen3next.attention.head_count": 16,
                      "qwen3next.attention.head_count_kv": Array.from({ length: 48 }, (_, index) =>
                        index % 4 === 3 ? 2 : 0,
                      ),
                      "qwen3next.attention.key_length": 256,
                      "qwen3next.attention.value_length": 256,
                    },
            },
          };
        }
        return undefined;
      });
      const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
      expect(snapshot).toMatchObject({
        onThisComputer: true,
        models: [
          {
            id: "qwen3:8b",
            sizeBytes: 5_225_376_047,
            quantization: "Q4_K_M",
            kvCacheBytesPerToken: 36 * 8 * 256 * 2,
          },
          {
            id: "qwen3-coder-next:latest",
            sizeBytes: 51_660_000_000,
            kvCacheBytesPerToken: 12 * 2 * 512 * 2,
          },
        ],
      });

      const remote = yield* probeOnce(registered("http://192.0.2.10:11434/v1", { enabled: false }));
      expect(remote.snapshot.onThisComputer).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("points a user who registered Ollama's own root at its /v1 address", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) =>
        path === "/api/tags" ? { json: { models: [] } } : undefined,
      );
      const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}`));
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).toContain("ending in /v1");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "never follows a redirect, so the key cannot reach a server the user did not register",
    () =>
      Effect.gen(function* () {
        const elsewhere = yield* stubServer(() => ({ json: { data: [] } }));
        const server = yield* stubServer(({ path }) =>
          path === "/v1/models"
            ? {
                status: 302,
                headers: { location: `http://127.0.0.1:${elsewhere.port}/v1/models` },
              }
            : undefined,
        );
        const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));

        expect(snapshot.status).toBe("error");
        expect(snapshot.message).toContain("redirected");
        expect(elsewhere.seen).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses credentials in the base URL without sending a request", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(() => ({ json: { data: [] } }));
      const { snapshot } = yield* probeOnce(
        registered(`http://admin:hunter2@127.0.0.1:${server.port}/v1`),
      );
      expect(snapshot).toMatchObject({
        status: "error",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        message: "Put credentials in the API key, not the address.",
      });
      expect(JSON.stringify(snapshot)).not.toContain("hunter2");
      const query = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1?key=abc`));
      expect(query.snapshot.status).toBe("error");
      expect(server.seen).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows a saved address that cannot be parsed without breaking the snapshot", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* probeOnce(registered("x@"));
      expect(snapshot).toMatchObject({ status: "error", baseUrl: "invalid address" });
      expect(snapshot.message).toContain("Enter a full address");
      // The snapshot still encodes for the wire, so the config stream keeps working.
      expect(yield* encodeSnapshots([snapshot])).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a rejected key, a turned-off server and one that does not answer", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(() => ({ status: 401, json: { error: "bad key" } }));
      const rejected = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
      expect(rejected.snapshot).toMatchObject({
        status: "error",
        message: "The server rejected the API key.",
        models: [],
      });

      const untouched = yield* stubServer(() => ({ json: { data: [] } }));
      const off = yield* probeOnce(
        registered(`http://127.0.0.1:${untouched.port}/v1`, { enabled: false }),
      );
      expect(off.snapshot).toMatchObject({ status: "unreachable", message: "Turned off." });
      expect(untouched.seen).toEqual([]);

      const closed = yield* stubServer(() => undefined);
      const port = closed.port;
      closed.close();
      const gone = yield* probeOnce(registered(`http://127.0.0.1:${port}/v1`));
      expect(gone.snapshot).toMatchObject({
        status: "unreachable",
        message: "Could not connect to the server.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends no Authorization header when no key is registered", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) =>
        path === "/v1/models" ? { json: { data: [{ id: "m" }] } } : undefined,
      );
      const { snapshot } = yield* probeOnce(
        registered(`http://127.0.0.1:${server.port}/v1`, { apiKey: "" }),
      );
      expect(snapshot.status).toBe("ready");
      for (const request of server.seen) expect(request.authorization).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});

describe("InferenceServerRegistry probe bounds", () => {
  const ollamaModels = (count: number) =>
    Array.from({ length: count }, (_, index) => `model-${index}:latest`);

  it.effect("refuses a model list larger than it reads, declared or streamed", () =>
    Effect.gen(function* () {
      const huge = "x".repeat(3 * 1024 * 1024);
      const declared = yield* stubServer(({ path }) =>
        path === "/v1/models" ? { text: huge } : undefined,
      );
      const streamed = yield* stubServer(({ path }) =>
        path === "/v1/models"
          ? { chunks: Array.from({ length: 48 }, () => "y".repeat(64 * 1024)) }
          : undefined,
      );
      for (const server of [declared, streamed]) {
        const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
        expect(snapshot).toMatchObject({
          status: "error",
          message: "The server's model list is too large to read.",
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps at most 500 models", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) =>
        path === "/v1/models"
          ? { json: { data: Array.from({ length: 600 }, (_, index) => ({ id: `m${index}` })) } }
          : undefined,
      );
      const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
      expect(snapshot.status).toBe("ready");
      expect(snapshot.models).toHaveLength(500);
    }).pipe(Effect.scoped),
  );

  it.effect("asks Ollama about a few new models per probe and the rest on later probes", () =>
    Effect.gen(function* () {
      const names = ollamaModels(40);
      const server = yield* stubServer(({ method, path }) => {
        if (path === "/v1/models") return { json: { data: names.map((id) => ({ id })) } };
        if (path === "/api/tags") {
          return { json: { models: names.map((name) => ({ name, digest: `sha256:${name}` })) } };
        }
        if (method === "POST" && path === "/api/show") {
          return {
            json: { model_info: { "general.architecture": "llama", "llama.context_length": 8192 } },
          };
        }
        return undefined;
      });
      const registry = yield* makeRegistry(registered(`http://127.0.0.1:${server.port}/v1`));
      const filled = (snapshot: InferenceServerSnapshot | undefined) =>
        snapshot?.models.filter((model) => model.trainedContextWindow !== undefined).length;

      // The startup probe may have run first; either way one probe adds at most 16.
      const first = filled((yield* registry.refresh(rtx))[0]);
      expect([16, 32]).toContain(first);
      yield* registry.refresh(rtx);
      expect(filled((yield* registry.refresh(rtx))[0])).toBe(40);
      // Each model was asked about exactly once.
      expect(server.seen.filter((request) => request.path === "/api/show")).toHaveLength(40);
    }).pipe(Effect.scoped),
  );

  it.effect("sends nothing outside the base path when it is not the origin or /v1", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) =>
        path === "/proxy/v1/models" ? { json: { data: [{ id: "m" }] } } : undefined,
      );
      const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/proxy/v1`));
      expect(snapshot.status).toBe("ready");
      // The model list, and the gateway protocol checks, which are POSTs under the base path.
      expect(new Set(server.seen.map((request) => request.path))).toEqual(
        new Set([
          "/proxy/v1/models",
          "/proxy/v1/chat/completions",
          "/proxy/v1/completions",
          "/proxy/v1/responses",
          "/proxy/v1/messages",
        ]),
      );
    }).pipe(Effect.scoped),
  );
});

describe("InferenceServerRegistry image support", () => {
  const imageOf = (snapshot: InferenceServerSnapshot, model: string) =>
    snapshot.models.find((candidate) => candidate.id === model)?.capabilities?.image;

  it.effect("reads vision from Ollama's /api/show capabilities, per model", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ method, path, body }) => {
        if (path === "/v1/models") {
          return {
            json: { data: ["llava:latest", "qwen3:8b", "old:latest"].map((id) => ({ id })) },
          };
        }
        if (path === "/api/tags") {
          return {
            json: {
              models: ["llava:latest", "qwen3:8b", "old:latest"].map((name) => ({
                name,
                digest: `sha256:${name}`,
              })),
            },
          };
        }
        if (method === "POST" && path === "/api/show") {
          const model = (JSON.parse(body) as { model: string }).model;
          if (model === "llava:latest") return { json: { capabilities: ["completion", "vision"] } };
          if (model === "qwen3:8b") return { json: { capabilities: ["completion", "tools"] } };
          // An Ollama too old to list capabilities says nothing, so the model stays unknown.
          return { json: { model_info: {} } };
        }
        return undefined;
      });
      const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
      expect(imageOf(snapshot, "llava:latest")).toEqual({ supported: true, source: "reported" });
      expect(imageOf(snapshot, "qwen3:8b")).toEqual({ supported: false, source: "reported" });
      expect(snapshot.models.find((model) => model.id === "old:latest")?.capabilities).toBe(
        undefined,
      );
      for (const request of server.seen) expect(request.authorization).toBe(`Bearer ${KEY}`);
    }).pipe(Effect.scoped),
  );

  it.effect("reads vision from LM Studio's native model list and llama.cpp's /props", () =>
    Effect.gen(function* () {
      const lmStudio = yield* stubServer(({ path }) => {
        if (path === "/v1/models") {
          return {
            json: {
              data: ["qwen2-vl", "llama-3"].map((id) => ({ id, owned_by: "organization_owner" })),
            },
          };
        }
        if (path === "/api/v0/models") {
          return {
            json: {
              data: [
                { id: "qwen2-vl", type: "vlm" },
                { id: "llama-3", type: "llm" },
                { id: "embed", type: "embeddings" },
              ],
            },
          };
        }
        return undefined;
      });
      const lm = (yield* probeOnce(registered(`http://127.0.0.1:${lmStudio.port}/v1`))).snapshot;
      expect(lm.engine).toBe("LM Studio");
      expect(imageOf(lm, "qwen2-vl")?.supported).toBe(true);
      expect(imageOf(lm, "llama-3")?.supported).toBe(false);

      const llamaCpp = (vision: boolean, ids: ReadonlyArray<string>) =>
        stubServer(({ path }) => {
          if (path === "/v1/models") {
            return { json: { data: ids.map((id) => ({ id, owned_by: "llamacpp" })) } };
          }
          if (path === "/props") return { json: { modalities: { vision } } };
          return undefined;
        });
      const single = yield* llamaCpp(true, ["gemma"]);
      expect(
        imageOf(
          (yield* probeOnce(registered(`http://127.0.0.1:${single.port}/v1`))).snapshot,
          "gemma",
        ),
      ).toEqual({ supported: true, source: "reported" });
      // /props describes one loaded model, so a longer list leaves each of them unknown.
      const several = yield* llamaCpp(true, ["a", "b"]);
      expect(
        imageOf(
          (yield* probeOnce(registered(`http://127.0.0.1:${several.port}/v1`))).snapshot,
          "a",
        ),
      ).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("lets a check outrank what the engine reports", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) => {
        if (path === "/v1/models")
          return { json: { data: [{ id: "gemma", owned_by: "llamacpp" }] } };
        if (path === "/props") return { json: { modalities: { vision: true } } };
        return undefined;
      });
      const baseUrl = `http://127.0.0.1:${server.port}/v1`;
      const context = yield* Layer.build(InferenceImageVerdicts.layerMemory);
      const verdicts = Context.get(context, InferenceImageVerdicts.InferenceImageVerdicts);
      yield* verdicts.record(baseUrl, "gemma", false);
      const registry = yield* makeRegistry(registered(baseUrl), {}, Layer.succeedContext(context));
      const [snapshot] = yield* registry.refresh(rtx);
      expect(imageOf(snapshot!, "gemma")).toMatchObject({ supported: false, source: "checked" });
    }).pipe(Effect.scoped),
  );

  it.effect("never asks for vision outside the origin or /v1", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) =>
        path === "/proxy/v1/models"
          ? { json: { data: [{ id: "gemma", owned_by: "llamacpp" }] } }
          : undefined,
      );
      const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/proxy/v1`));
      expect(imageOf(snapshot, "gemma")).toBeUndefined();
      expect(server.seen.some((request) => !request.path.startsWith("/proxy/v1/"))).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("InferenceServerRegistry broadcasts", () => {
  it.effect("tells clients about new models, not about every probe's time and load", () =>
    Effect.gen(function* () {
      let models = ["glm-4.6"];
      let running = 0;
      const server = yield* stubServer(({ path }) => {
        if (path === "/v1/models") {
          return { json: { data: models.map((id) => ({ id, owned_by: "vllm" })) } };
        }
        if (path === "/metrics") {
          running++;
          return { text: `vllm:num_requests_running ${running}\nvllm:num_requests_waiting 0\n` };
        }
        return undefined;
      });
      const registry = yield* makeRegistry(registered(`http://127.0.0.1:${server.port}/v1`));
      const [before] = yield* registry.refresh(rtx);

      const subscribed = yield* Deferred.make<void>();
      const heard = yield* registry.streamChanges.pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      yield* TestClock.adjust("5 minutes");
      const [probed] = yield* registry.refresh(rtx);
      // `current` has the new probe even though nobody was told about it.
      expect(probed?.checkedAt).not.toBe(before?.checkedAt);
      expect(probed?.load?.running).not.toBe(before?.load?.running);

      models = ["glm-4.6", "qwen3-32b"];
      yield* registry.refresh(rtx);
      const [, next] = Array.from(yield* Fiber.join(heard));
      expect(next?.[0]?.models.map((model) => model.id)).toEqual(["glm-4.6", "qwen3-32b"]);
    }).pipe(Effect.scoped),
  );
});

describe("InferenceServerRegistry gateway queue", () => {
  it.effect("carries the gateway's queue on the server's snapshot through probes until idle", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) =>
        path === "/v1/models" ? { json: { data: [{ id: "glm-4.6" }] } } : undefined,
      );
      const registry = yield* makeRegistry(registered(`http://127.0.0.1:${server.port}/v1`));
      yield* registry.refresh(rtx);
      const queue = {
        capacity: 1,
        waiting: [{ purpose: "background" as const, position: 1 }],
      };
      // What is running stays off the wire; only waiting requests ride on the snapshot.
      yield* registry.publishGatewayQueue(rtx, {
        ...queue,
        active: [{ purpose: "interactive" as const }],
      } as typeof queue);
      expect((yield* registry.current)[0]?.gatewayQueue).toEqual(queue);
      // A probe replaces the server's facts but keeps the queue it did not measure.
      const [probed] = yield* registry.refresh(rtx);
      expect(probed?.status).toBe("ready");
      expect((yield* registry.current)[0]?.gatewayQueue).toEqual(queue);
      yield* registry.publishGatewayQueue(rtx, { capacity: 1, waiting: [] });
      const [idle] = yield* registry.current;
      expect(idle?.status).toBe("ready");
      expect(idle?.gatewayQueue).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});

describe("InferenceServerRegistry served context windows", () => {
  const linked = ProviderInstanceId.make("pi_rtx");
  const unlinked = ProviderInstanceId.make("pi");
  const instances = {
    [linked]: { driver: ProviderDriverKind.make("pi"), inferenceServerId: rtx },
    [unlinked]: { driver: ProviderDriverKind.make("pi") },
  };

  it.effect("gives handoff budgets the window a linked, enabled, ready server serves", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ path }) =>
        path === "/v1/models"
          ? { json: { data: [{ id: "glm-4.6", owned_by: "vllm", max_model_len: 32768 }] } }
          : undefined,
      );
      const baseUrl = `http://127.0.0.1:${server.port}/v1`;
      const registry = yield* makeRegistry(registered(baseUrl), instances);
      yield* registry.refresh(rtx);

      expect(yield* registry.servedContextWindow({ instanceId: linked, model: "glm-4.6" })).toBe(
        32768,
      );
      // Harness slugs carry a provider prefix.
      expect(
        yield* registry.servedContextWindow({ instanceId: linked, model: "rtx/glm-4.6" }),
      ).toBe(32768);
      expect(
        yield* registry.servedContextWindow({ instanceId: linked, model: "other-model" }),
      ).toBeUndefined();
      expect(
        yield* registry.servedContextWindow({ instanceId: unlinked, model: "glm-4.6" }),
      ).toBeUndefined();

      const off = yield* makeRegistry(registered(baseUrl, { enabled: false }), instances);
      yield* off.refresh(rtx);
      expect(
        yield* off.servedContextWindow({ instanceId: linked, model: "glm-4.6" }),
      ).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});

describe("InferenceServerRegistry KV cache layout", () => {
  const show = (architecture: string, fields: Record<string, unknown>) =>
    InferenceServerRegistry.readOllamaShow({
      model_info: Object.fromEntries([
        ["general.architecture", architecture],
        ...Object.entries(fields).map(([key, value]) => [`${architecture}.${key}`, value]),
      ]),
    });

  it("counts a known sliding-window model's local layers at their window", () => {
    // gemma3:27b's metadata on ollama.com: 10 of its 62 layers are global.
    expect(
      show("gemma3", {
        block_count: 62,
        "attention.head_count_kv": 16,
        "attention.key_length": 128,
        "attention.value_length": 128,
        "attention.sliding_window": 1024,
      }),
    ).toEqual({
      kvCacheBytesPerToken: 10 * 16 * 256 * 2,
      kvCacheWindowBytes: 52 * 16 * 256 * 2 * 1024,
    });
    expect(
      show("gpt-oss", {
        block_count: 24,
        "attention.head_count_kv": 8,
        "attention.key_length": 64,
        "attention.value_length": 64,
        "attention.sliding_window": 128,
      }),
    ).toEqual({
      kvCacheBytesPerToken: 12 * 8 * 128 * 2,
      kvCacheWindowBytes: 12 * 8 * 128 * 2 * 128,
    });
  });

  it("gives no KV figure for a sliding window on layers it can't name", () => {
    expect(
      show("phi3", {
        context_length: 131_072,
        block_count: 48,
        "attention.head_count_kv": 8,
        "attention.key_length": 256,
        "attention.value_length": 256,
        "attention.sliding_window": 1024,
      }),
    ).toEqual({ trainedContextWindow: 131_072 });
  });
});

describe("InferenceServerRegistry — Responses API 400 guard, preflight health check, and model unload", () => {
  it.effect(
    "does NOT falsely mark an incompatible Ollama endpoint returning HTTP 400 on /v1/responses as supporting responses",
    () =>
      Effect.gen(function* () {
        const server = yield* stubServer(({ method, path }) => {
          if (path === "/v1/models") {
            return { json: { data: [{ id: "qwen3-coder:30b", owned_by: "library" }] } };
          }
          if (path === "/api/tags") {
            return { json: { models: [{ name: "qwen3-coder:30b" }] } };
          }
          if (method === "POST" && path === "/v1/chat/completions") return { status: 400 };
          if (method === "POST" && path === "/v1/responses") {
            return { status: 400, json: { error: { message: "invalid request" } } };
          }
          return undefined;
        });
        const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
        expect(snapshot.status).toBe("ready");
        expect(snapshot.apiProtocols).toEqual(["chat-completions"]);
        expect(snapshot.apiProtocols).not.toContain("responses");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "marks /v1/responses supported when Ollama 0.40+ answers 400 invalid_request_error for missing model",
    () =>
      Effect.gen(function* () {
        const server = yield* stubServer(({ method, path }) => {
          if (path === "/v1/models") {
            return { json: { data: [{ id: "qwen3-coder:30b", owned_by: "library" }] } };
          }
          if (path === "/api/tags") {
            return { json: { models: [{ name: "qwen3-coder:30b" }] } };
          }
          if (method === "POST" && path === "/v1/chat/completions") return { status: 400 };
          if (method === "POST" && path === "/v1/responses") {
            return {
              status: 400,
              json: {
                error: {
                  message: "model is required",
                  type: "invalid_request_error",
                  param: null,
                  code: "invalid_request_error",
                },
              },
            };
          }
          return undefined;
        });
        const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
        expect(snapshot.apiProtocols).toContain("chat-completions");
        expect(snapshot.apiProtocols).toContain("responses");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "marks /v1/responses supported when the server answers 422 validation error or 200",
    () =>
      Effect.gen(function* () {
        const server = yield* stubServer(({ method, path }) => {
          if (path === "/v1/models") return { json: { data: [{ id: "gpt-oss:20b" }] } };
          if (method === "POST" && path === "/v1/chat/completions") return { status: 400 };
          if (method === "POST" && path === "/v1/responses") {
            return { status: 422, json: { detail: "missing required field: model" } };
          }
          return undefined;
        });
        const { snapshot } = yield* probeOnce(registered(`http://127.0.0.1:${server.port}/v1`));
        expect(snapshot.apiProtocols).toContain("chat-completions");
        expect(snapshot.apiProtocols).toContain("responses");
      }).pipe(Effect.scoped),
  );

  it.effect("unloadModel sends Ollama POST /api/generate with { model, keep_alive: 0 }", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(({ method, path }) => {
        if (path === "/v1/models") return { json: { data: [{ id: "qwen3-coder:30b" }] } };
        if (method === "POST" && path === "/api/generate") {
          return { status: 200, json: { done: true, done_reason: "unload" } };
        }
        return undefined;
      });
      const registry = yield* makeRegistry(registered(`http://127.0.0.1:${server.port}/v1`));
      const result = yield* registry.unloadModel(rtx, "qwen3-coder:30b");
      expect(result).toEqual({
        unloaded: true,
        serverId: rtx,
        modelId: "qwen3-coder:30b",
        message: "Unloaded qwen3-coder:30b from memory.",
      });
      const unloadReq = server.seen.find(
        (req) => req.method === "POST" && req.path === "/api/generate",
      );
      expect(unloadReq).toBeDefined();
      expect(JSON.parse(unloadReq!.body)).toEqual({
        model: "qwen3-coder:30b",
        keep_alive: 0,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("checkEndpointHealth fails fast within 10s on a blackholed/hanging endpoint", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const hangingServer = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
              const srv = NodeHttp.createServer(() => {
                Deferred.doneUnsafe(asked, Exit.void);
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

      const client = yield* Effect.service(HttpClient.HttpClient).pipe(
        Effect.provide(FetchHttpClient.layer),
      );
      const fiber = yield* InferenceServerRegistry.checkEndpointHealth(
        client,
        `http://127.0.0.1:${hangingServer.port}/v1`,
        "",
      ).pipe(Effect.forkChild);

      yield* Deferred.await(asked);
      yield* TestClock.adjust("10 seconds");
      const health = yield* Fiber.join(fiber);
      expect(health.ok).toBe(false);
      if (!health.ok) {
        expect(health.timedOut).toBe(true);
        expect(health.reason).toContain("timed out after 10s");
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "detects owned_by: 'mlx' as MLX engine and exposes default reasoningEfforts for Ollama thinking models (P2)",
    () =>
      Effect.gen(function* () {
        const mlx = yield* stubServer(({ path }) =>
          path === "/v1/models"
            ? { json: { data: [{ id: "mlx-community/Qwen3-32B-4bit", owned_by: "mlx" }] } }
            : undefined,
        );
        const { snapshot: mlxSnap } = yield* probeOnce(
          registered(`http://127.0.0.1:${mlx.port}/v1`),
        );
        expect(mlxSnap.engine).toBe("MLX");

        const ollama = yield* stubServer(({ method, path, body }) => {
          if (path === "/v1/models") {
            return { json: { data: [{ id: "qwen3.5:9b", owned_by: "library" }] } };
          }
          if (path === "/api/tags") {
            return { json: { models: [{ name: "qwen3.5:9b", digest: "sha256:think" }] } };
          }
          if (method === "POST" && path === "/api/show") {
            const parsed = JSON.parse(body || "{}") as { model?: string };
            if (parsed.model === "qwen3.5:9b") {
              return {
                json: {
                  capabilities: ["completion", "tools", "thinking"],
                  parameters: "num_ctx 32768",
                },
              };
            }
          }
          return undefined;
        });
        const { snapshot: ollamaSnap } = yield* probeOnce(
          registered(`http://127.0.0.1:${ollama.port}/v1`),
        );
        expect(ollamaSnap.models[0]).toMatchObject({
          id: "qwen3.5:9b",
          servedContextWindow: 32768,
          reasoningEfforts: ["low", "medium", "high"],
        });
      }).pipe(Effect.scoped),
  );

  it("recognizes KV layouts for gemma4, qwen3.5, qwen3.6, and mistral sliding-window architectures", () => {
    // gemma4: 5:1 sliding:global (60 layers -> 10 global, 50 sliding)
    const gemma4 = InferenceServerRegistry.readOllamaShow({
      model_info: {
        "general.architecture": "gemma4",
        "gemma4.block_count": 60,
        "gemma4.attention.head_count": 16,
        "gemma4.attention.head_count_kv": 8,
        "gemma4.attention.key_length": 256,
        "gemma4.attention.value_length": 256,
        "gemma4.attention.sliding_window": 1024,
      },
    });
    expect(gemma4.kvCacheBytesPerToken).toBe(10 * 8 * 512 * 2);
    expect(gemma4.kvCacheWindowBytes).toBe(50 * 8 * 512 * 2 * 1024);

    // qwen3.5 / qwen3.6: 3:1 hybrid (32 layers -> 8 global, 24 sliding)
    for (const arch of ["qwen3.5", "qwen3.6"]) {
      const qwen = InferenceServerRegistry.readOllamaShow({
        model_info: {
          "general.architecture": arch,
          [`${arch}.block_count`]: 32,
          [`${arch}.attention.head_count`]: 32,
          [`${arch}.attention.head_count_kv`]: 8,
          [`${arch}.attention.key_length`]: 128,
          [`${arch}.attention.value_length`]: 128,
          [`${arch}.attention.sliding_window`]: 4096,
        },
      });
      expect(qwen.kvCacheBytesPerToken).toBe(8 * 8 * 256 * 2);
      expect(qwen.kvCacheWindowBytes).toBe(24 * 8 * 256 * 2 * 4096);
    }

    // mistral: all layers sliding -> 0 per-token growth, bounded windowBytes
    const mistral = InferenceServerRegistry.readOllamaShow({
      model_info: {
        "general.architecture": "mistral",
        "mistral.block_count": 32,
        "mistral.attention.head_count": 32,
        "mistral.attention.head_count_kv": 8,
        "mistral.attention.key_length": 128,
        "mistral.attention.value_length": 128,
        "mistral.attention.sliding_window": 4096,
      },
    });
    expect(mistral.kvCacheBytesPerToken).toBe(0);
    expect(mistral.kvCacheWindowBytes).toBe(32 * 8 * 256 * 2 * 4096);
  });

  it("distinguishes ECONNREFUSED, DNS, TLS, and timeout error classes in classifyProbeError and checkEndpointHealth", () => {
    expect(InferenceServerRegistry.classifyProbeError({ cause: { code: "ECONNREFUSED" } })).toEqual(
      { kind: "connection_refused", code: "ECONNREFUSED" },
    );
    expect(InferenceServerRegistry.classifyProbeError({ cause: { code: "ENOTFOUND" } })).toEqual({
      kind: "dns_error",
      code: "ENOTFOUND",
    });
    expect(InferenceServerRegistry.classifyProbeError({ cause: { code: "EAI_AGAIN" } })).toEqual({
      kind: "dns_error",
      code: "EAI_AGAIN",
    });
    expect(
      InferenceServerRegistry.classifyProbeError({
        cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" },
      }),
    ).toEqual({ kind: "tls_error", code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    expect(
      InferenceServerRegistry.classifyProbeError({ cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }),
    ).toEqual({ kind: "timeout", code: "UND_ERR_CONNECT_TIMEOUT" });
  });

  it("models Qwen3.5/3.6 hybrid linear-attention KV ratio via full_attention_interval without sliding_window", () => {
    const qwen35Linear = InferenceServerRegistry.readOllamaShow({
      model_info: {
        "general.architecture": "qwen3.5",
        "qwen3.5.block_count": 32,
        "qwen3.5.full_attention_interval": 4,
        "qwen3.5.attention.head_count": 32,
        "qwen3.5.attention.head_count_kv": 8,
        "qwen3.5.attention.key_length": 128,
        "qwen3.5.attention.value_length": 128,
      },
    });
    // Only 32 / 4 = 8 full-attention layers allocate token-growing KV cache
    expect(qwen35Linear.kvCacheBytesPerToken).toBe(8 * 8 * 256 * 2);
    expect(qwen35Linear.kvCacheWindowBytes).toBeUndefined();
  });

  it.effect(
    "unloads models from LM Studio via /api/v1/models/unload with graceful DELETE fallback",
    () =>
      Effect.gen(function* () {
        const seenPaths: Array<string> = [];
        const lmStudioV1 = yield* stubServer((request) => {
          seenPaths.push(`${request.method} ${request.path}`);
          if (request.method === "POST" && request.path === "/api/v1/models/unload") {
            return { status: 200, json: { unloaded: true } };
          }
          return undefined;
        });
        const client = yield* HttpClient.HttpClient;
        const v1Res = yield* InferenceServerRegistry.unloadLmStudioModel(
          client,
          `http://127.0.0.1:${lmStudioV1.port}`,
          "",
          InferenceServerId.make("lmstudio"),
          "qwen3-coder-30b",
        );
        expect(v1Res.unloaded).toBe(true);
        expect(seenPaths).toContain("POST /api/v1/models/unload");

        const legacyPaths: Array<string> = [];
        const lmStudioLegacy = yield* stubServer((request) => {
          legacyPaths.push(`${request.method} ${request.path}`);
          if (request.method === "POST" && request.path === "/api/v1/models/unload") {
            return { status: 404 };
          }
          if (request.method === "DELETE" && request.path === "/api/v0/models/qwen3-coder-30b") {
            return { status: 200, json: { ok: true } };
          }
          return undefined;
        });
        const legacyRes = yield* InferenceServerRegistry.unloadLmStudioModel(
          client,
          `http://127.0.0.1:${lmStudioLegacy.port}`,
          "",
          InferenceServerId.make("lmstudio-legacy"),
          "qwen3-coder-30b",
        );
        expect(legacyRes.unloaded).toBe(true);
        expect(legacyPaths).toEqual([
          "POST /api/v1/models/unload",
          "DELETE /api/v0/models/qwen3-coder-30b",
        ]);
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped),
  );

  it.effect(
    "handles clean Ollama unload (including /api/chat fallback) and skips unsupported/disabled local engines",
    () =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const chatFallbackPaths: Array<string> = [];
        const ollamaChatOnly = yield* stubServer((request) => {
          chatFallbackPaths.push(`${request.method} ${request.path}`);
          if (request.method === "POST" && request.path === "/api/generate") {
            return { status: 400, json: { error: "model does not support generate" } };
          }
          if (request.method === "POST" && request.path === "/api/chat") {
            const parsed = JSON.parse(request.body) as { keep_alive?: number; model?: string };
            expect(parsed).toEqual({ model: "qwen3:8b", messages: [], keep_alive: 0 });
            return { status: 200, json: { done: true } };
          }
          return undefined;
        });

        const fallbackRes = yield* InferenceServerRegistry.unloadOllamaModel(
          client,
          `http://127.0.0.1:${ollamaChatOnly.port}`,
          "",
          rtx,
          "qwen3:8b",
        );
        expect(fallbackRes.unloaded).toBe(true);
        expect(chatFallbackPaths).toEqual(["POST /api/generate", "POST /api/chat"]);

        const llamaCppSeen: Array<string> = [];
        const llamaCpp = yield* stubServer((request) => {
          llamaCppSeen.push(`${request.method} ${request.path}`);
          if (request.method === "GET" && request.path === "/v1/models") {
            return { json: { data: [{ id: "qwen3.gguf", owned_by: "llamacpp" }] } };
          }
          if (request.method === "GET" && request.path === "/slots") {
            return { json: [{ id: 0 }] };
          }
          return undefined;
        });

        const disabledId = InferenceServerId.make("disabled-srv");
        const reg = yield* makeRegistry({
          [rtx]: { baseUrl: `http://127.0.0.1:${llamaCpp.port}/v1`, apiKey: "", enabled: true },
          [disabledId]: {
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "",
            enabled: false,
          },
        });
        yield* reg.refresh();

        const disabledUnload = yield* reg.unloadModel(disabledId, "qwen3:8b");
        expect(disabledUnload.unloaded).toBe(false);
        expect(disabledUnload.message).toContain("disabled");

        const llamaUnload = yield* reg.unloadModel(rtx, "qwen3.gguf");
        expect(llamaUnload.unloaded).toBe(false);
        expect(llamaUnload.message).toContain("llama.cpp");
        expect(llamaCppSeen.some((p) => p.includes("/api/generate"))).toBe(false);
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped),
  );
});
