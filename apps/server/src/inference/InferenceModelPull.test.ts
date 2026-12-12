// @effect-diagnostics nodeBuiltinImport:off - Pulls run against real loopback HTTP stubs of Ollama.
import * as NodeHttp from "node:http";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import * as InferenceModelPull from "./InferenceModelPull.ts";

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

/** A loopback HTTP server; `serve` writes each reply, and may hold the response open. */
const stubServer = (
  serve: (method: string, path: string, response: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly port: number; readonly seen: Array<Seen>; close: () => void }>(
          (resolve) => {
            const seen: Array<Seen> = [];
            const server = NodeHttp.createServer((incoming, response) => {
              const chunks: Array<Buffer> = [];
              incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
              incoming.on("end", () => {
                const method = incoming.method ?? "GET";
                const path = incoming.url ?? "/";
                seen.push({ method, path, body: Buffer.concat(chunks).toString("utf8") });
                serve(method, path, response);
              });
            });
            server.listen(0, "127.0.0.1", () => {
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

const ndjson = (lines: ReadonlyArray<unknown>) =>
  lines.map((line) => `${JSON.stringify(line)}\n`).join("");

/** Ollama: lists its models at /api/tags and answers a pull with `pullBody`. */
const ollama = (pullBody: string, pullStatus = 200) =>
  stubServer((method, path, response) => {
    if (method === "GET" && path === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [] }));
      return;
    }
    if (method === "POST" && path === "/api/pull") {
      response.writeHead(pullStatus, { "content-type": "application/x-ndjson" });
      response.end(pullBody);
      return;
    }
    response.writeHead(404);
    response.end();
  });

const pullService = Effect.service(InferenceModelPull.InferenceModelPull).pipe(
  Effect.provide(InferenceModelPull.layer.pipe(Layer.provide(FetchHttpClient.layer))),
);

const pullAll = (baseUrl: string, model = "qwen3:8b") =>
  Effect.gen(function* () {
    const service = yield* pullService;
    return yield* service.pull({ baseUrl, model }).pipe(Stream.runCollect, Effect.exit);
  });

const GB = 1_000_000_000;

describe("InferenceModelPull", () => {
  it.effect("pulls through Ollama's own API and passes on each step and whole percent", () =>
    Effect.gen(function* () {
      const progress = Array.from({ length: 401 }, (_, index) => ({
        status: "pulling a3de86cd1c13",
        digest: "sha256:a3de",
        total: 5.2 * GB,
        completed: Math.round((5.2 * GB * index) / 400),
      }));
      const server = yield* ollama(
        ndjson([
          { status: "pulling manifest" },
          ...progress,
          { status: "pulling ae370d884f10", digest: "sha256:ae37", total: 1700, completed: 1700 },
          { status: "verifying sha256 digest" },
          { status: "writing manifest" },
          { status: "success" },
        ]),
      );
      const exit = yield* pullAll(`http://127.0.0.1:${server.port}/v1`);
      expect(Exit.isSuccess(exit)).toBe(true);
      const events = Exit.isSuccess(exit) ? exit.value : [];
      expect(events[0]).toEqual({ status: "pulling manifest" });
      // 0% to 100% of the big part, then the small part: never one event per line.
      expect(events.filter((event) => event.status === "pulling a3de86cd1c13")).toHaveLength(101);
      expect(events.at(-1)).toEqual({
        status: "success",
        completedBytes: 5.2 * GB + 1700,
        totalBytes: 5.2 * GB + 1700,
        done: true,
      });
      expect(server.seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /api/tags",
        "POST /api/pull",
      ]);
      expect(JSON.parse(server.seen[1]!.body)).toEqual({ model: "qwen3:8b", stream: true });
    }),
  );

  it.effect("asks only this computer's loopback", () =>
    Effect.gen(function* () {
      for (const baseUrl of [
        "http://192.168.1.20:11434/v1",
        "http://rtx.local:11434/v1",
        "https://127.0.0.1:11434/v1",
        "http://user:pass@127.0.0.1:11434/v1",
      ]) {
        const exit = yield* pullAll(baseUrl);
        expect(exit).toMatchObject({
          _tag: "Failure",
        });
        expect(Exit.isFailure(exit) && String(exit.cause)).toContain("on this computer");
      }
      expect(InferenceModelPull.loopbackOrigin("http://localhost:11434/v1")).toBe(
        "http://127.0.0.1:11434",
      );
      expect(InferenceModelPull.loopbackOrigin("http://[::1]:11434/v1")).toBe("http://[::1]:11434");
    }),
  );

  it.effect("pulls nothing from a server that doesn't answer as Ollama", () =>
    Effect.gen(function* () {
      const server = yield* stubServer((_method, _path, response) => {
        response.writeHead(404);
        response.end();
      });
      const exit = yield* pullAll(`http://127.0.0.1:${server.port}/v1`);
      expect(Exit.isFailure(exit) && String(exit.cause)).toContain("did not answer as Ollama");
      expect(server.seen.map(({ method }) => method)).toEqual(["GET"]);
    }),
  );

  it.effect("fails with Ollama's own words, and when the download ends early", () =>
    Effect.gen(function* () {
      const missing = yield* ollama(
        ndjson([
          { status: "pulling manifest" },
          { error: "pull model manifest: file does not exist" },
        ]),
      );
      const refused = yield* ollama(JSON.stringify({ error: "invalid model name" }), 400);
      const cut = yield* ollama(
        ndjson([
          { status: "pulling manifest" },
          { status: "pulling a3de", digest: "sha256:a3de", total: 100, completed: 40 },
        ]),
      );
      const message = (exit: Exit.Exit<unknown, unknown>) =>
        Exit.isFailure(exit) ? String(exit.cause) : "";
      expect(message(yield* pullAll(`http://127.0.0.1:${missing.port}/v1`))).toContain(
        "file does not exist",
      );
      expect(message(yield* pullAll(`http://127.0.0.1:${refused.port}/v1`))).toContain(
        "invalid model name",
      );
      expect(message(yield* pullAll(`http://127.0.0.1:${cut.port}/v1`))).toContain(
        "stopped before it finished",
      );
    }),
  );

  it.effect("stops Ollama's download when the stream ends", () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const server = yield* stubServer((method, path, response) => {
        if (path === "/api/tags") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ models: [] }));
          return;
        }
        if (method !== "POST") return;
        response.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.write(ndjson([{ status: "pulling manifest" }]));
      });
      const service = yield* pullService;
      const first = yield* Deferred.make<void>();
      const fiber = yield* service
        .pull({ baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "qwen3:8b" })
        .pipe(
          Stream.runForEach(() => Deferred.succeed(first, undefined)),
          Effect.forkChild,
        );
      yield* Deferred.await(first);
      yield* Fiber.interrupt(fiber);
      yield* Deferred.await(closed);
    }),
  );
});
