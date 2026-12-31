// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - a stand-in Ollama server over real HTTP.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type { LocalModelPullState } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { LOCAL_MODEL_CATALOG } from "./catalog.ts";
import * as LocalModels from "./LocalModels.ts";
import {
  MAX_PULL_LINE_BYTES,
  OLLAMA_TAG,
  ollamaBaseUrl,
  runModelCheck,
  runPull,
} from "./ollamaClient.ts";

type Handler = (path: string, body: Record<string, unknown>, res: NodeHttp.ServerResponse) => void;

const servers: NodeHttp.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function fakeOllama(handler: Handler): Promise<string> {
  const server = NodeHttp.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => handler(req.url ?? "", raw ? JSON.parse(raw) : {}, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
}

const json = (res: NodeHttp.ServerResponse, value: unknown) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(value));
};

describe("ollama client", () => {
  it("validates registry/owner/quant OLLAMA_TAG values and rejects traversal, schemes, and smuggling", () => {
    expect(OLLAMA_TAG.test("qwen4:35b-a3b")).toBe(true);
    expect(OLLAMA_TAG.test("glm-4.7-flash")).toBe(true);
    expect(OLLAMA_TAG.test("owner/model:tag")).toBe(true);
    expect(OLLAMA_TAG.test("hf.co/Org/Model:Quant")).toBe(true);
    expect(OLLAMA_TAG.test("hf.co/huihui-ai/Huihui-Qwen4-35B-A3B-abliterated:Q4_K_M")).toBe(true);

    // Reject path traversal, URL schemes, credentials, query/fragment, whitespace, NUL
    expect(OLLAMA_TAG.test("../etc/passwd")).toBe(false);
    expect(OLLAMA_TAG.test("hf.co/../secret:Q4")).toBe(false);
    expect(OLLAMA_TAG.test("org/foo..bar:latest")).toBe(false);
    expect(OLLAMA_TAG.test("https://hf.co/Org/Model")).toBe(false);
    expect(OLLAMA_TAG.test("http://127.0.0.1/model")).toBe(false);
    expect(OLLAMA_TAG.test("file:///etc/passwd")).toBe(false);
    expect(OLLAMA_TAG.test("user@hf.co/Org/Model")).toBe(false);
    expect(OLLAMA_TAG.test("hf.co/Org/Model?x=1")).toBe(false);
    expect(OLLAMA_TAG.test("hf.co/Org/Model#frag")).toBe(false);
    expect(OLLAMA_TAG.test("hf.co/Org/Model with space")).toBe(false);
    expect(OLLAMA_TAG.test("hf.co/Org/Model\0")).toBe(false);
    expect(OLLAMA_TAG.test("")).toBe(false);
    expect(OLLAMA_TAG.test("/leading/slash")).toBe(false);
    expect(OLLAMA_TAG.test("a".repeat(161))).toBe(false);
  });

  it("reads OLLAMA_HOST the way Ollama does and pins localhost to 127.0.0.1", () => {
    expect(ollamaBaseUrl({})).toBe("http://127.0.0.1:11434");
    expect(ollamaBaseUrl({ OLLAMA_HOST: "0.0.0.0" })).toBe("http://127.0.0.1:11434");
    expect(ollamaBaseUrl({ OLLAMA_HOST: "http://localhost:9000" })).toBe("http://127.0.0.1:9000");
    expect(ollamaBaseUrl({ OLLAMA_HOST: "localhost:11434" })).toBe("http://127.0.0.1:11434");
  });

  it("passes a model that calls the tool and uses its result", async () => {
    const base = await fakeOllama((path, body, res) => {
      if (path === "/api/tags") return json(res, { models: [{ name: "good:1b" }] });
      const messages = body.messages as { role: string }[];
      if (messages.some((m) => m.role === "tool")) {
        return json(res, {
          message: { role: "assistant", content: "Light rain, 47°F in Olympia." },
          eval_count: 40,
          eval_duration: 1_000_000_000,
        });
      }
      return json(res, {
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "get_weather", arguments: { city: "Olympia" } } }],
        },
      });
    });
    const result = await runModelCheck(base, "good:1b");
    expect(result.passed).toBe(true);
    expect(result.tokensPerSecond).toBe(40);
    expect(result.steps.map((s) => s.ok)).toEqual([true, true, true]);
  });

  it("fails a model that answers in text instead of calling the tool", async () => {
    const base = await fakeOllama((path, _body, res) => {
      if (path === "/api/tags") return json(res, { models: [{ name: "chatty:1b" }] });
      return json(res, { message: { role: "assistant", content: "It is probably raining." } });
    });
    const result = await runModelCheck(base, "chatty:1b");
    expect(result.passed).toBe(false);
    expect(result.steps[1]).toMatchObject({ label: "Calls a tool when asked", ok: false });
  });

  it("says plainly when Ollama isn't running or the model isn't installed", async () => {
    const down = await runModelCheck("http://127.0.0.1:9", "x:1b");
    expect(down.steps[0]?.label).toBe("Ollama is running");
    const base = await fakeOllama((_path, _body, res) => json(res, { models: [] }));
    const missing = await runModelCheck(base, "x:1b");
    expect(missing.steps[0]).toMatchObject({ label: "Model is installed", ok: false });
  });

  it("adds up layer progress while pulling and ends done", async () => {
    const base = await fakeOllama((_path, _body, res) => {
      res.write(`${JSON.stringify({ status: "pulling manifest" })}\n`);
      res.write(
        `${JSON.stringify({ status: "pulling a", digest: "a", total: 100, completed: 50 })}\n`,
      );
      res.write(
        `${JSON.stringify({ status: "pulling b", digest: "b", total: 100, completed: 100 })}\n`,
      );
      res.end(`${JSON.stringify({ status: "success" })}\n`);
    });
    const seen: Partial<LocalModelPullState>[] = [];
    await runPull(base, "m:1b", (patch) => seen.push(patch));
    expect(seen.some((p) => p.completedBytes === 150 && p.totalBytes === 200)).toBe(true);
    expect(seen.at(-1)).toMatchObject({ status: "done", completedBytes: 200 });
  });

  it("reports Ollama's error when a pull fails", async () => {
    const base = await fakeOllama((_path, _body, res) => {
      res.end(`${JSON.stringify({ error: "pull model manifest: file does not exist" })}\n`);
    });
    const seen: Partial<LocalModelPullState>[] = [];
    await runPull(base, "nope:1b", (patch) => seen.push(patch));
    expect(seen.at(-1)).toMatchObject({ status: "failed" });
  });

  it("stops a download that goes quiet instead of showing it as running forever", async () => {
    const base = await fakeOllama((_path, _body, res) => {
      // Starts, then never sends another byte.
      res.write(`${JSON.stringify({ status: "pulling manifest" })}\n`);
    });
    const seen: Partial<LocalModelPullState>[] = [];
    await runPull(base, "m:1b", (patch) => seen.push(patch), 200);
    expect(seen.at(-1)).toMatchObject({ status: "failed" });
    expect(seen.at(-1)?.message).toContain("stopped sending");
  });

  it("enforces strict loopback on OLLAMA_HOST, blocks redirects, survives malformed NDJSON, and supports AbortSignal pull cancellation", async () => {
    // Rejects remote URLs, credentials, query strings, and IPv4-mapped IPv6 smuggling
    expect(ollamaBaseUrl({ OLLAMA_HOST: "https://evil.example.com:11434" })).toBe(
      "http://127.0.0.1:11434",
    );
    expect(ollamaBaseUrl({ OLLAMA_HOST: "http://user:pass@127.0.0.1:11434" })).toBe(
      "http://127.0.0.1:11434",
    );
    expect(ollamaBaseUrl({ OLLAMA_HOST: "http://127.0.0.1:11434?leak=1" })).toBe(
      "http://127.0.0.1:11434",
    );
    expect(ollamaBaseUrl({ OLLAMA_HOST: "http://[::ffff:192.168.1.5]:11434" })).toBe(
      "http://127.0.0.1:11434",
    );

    // Blocks HTTP 302 redirects on pull & check
    const redirectBase = await fakeOllama((_path, _body, res) => {
      res.writeHead(302, { location: "https://evil.example.com/steal" });
      res.end();
    });
    const redirectSeen: Partial<LocalModelPullState>[] = [];
    await runPull(redirectBase, "m:1b", (patch) => redirectSeen.push(patch));
    expect(redirectSeen.at(-1)).toMatchObject({ status: "failed" });
    const redirectCheck = await runModelCheck(redirectBase, "m:1b");
    expect(redirectCheck.passed).toBe(false);

    // Survives malformed NDJSON lines and completes cleanly on final success line
    const noisyBase = await fakeOllama((_path, _body, res) => {
      res.write("not valid json {{{\n");
      res.write(
        `${JSON.stringify({ status: "pulling a", digest: "a", total: 100, completed: 100 })}\n`,
      );
      res.write("12345\n");
      res.end(JSON.stringify({ status: "success" }));
    });
    const noisySeen: Partial<LocalModelPullState>[] = [];
    await runPull(noisyBase, "m:1b", (patch) => noisySeen.push(patch));
    expect(noisySeen.at(-1)).toMatchObject({
      status: "done",
      completedBytes: 100,
      totalBytes: 100,
    });

    // Cleanly cancels an in-flight pull via AbortSignal
    const controller = new AbortController();
    const slowBase = await fakeOllama((_path, _body, res) => {
      res.write(`${JSON.stringify({ status: "pulling manifest" })}\n`);
      queueMicrotask(() => controller.abort());
    });
    const cancelSeen: Partial<LocalModelPullState>[] = [];
    await runPull(slowBase, "m:1b", (patch) => cancelSeen.push(patch), 10_000, controller.signal);
    expect(cancelSeen.at(-1)).toMatchObject({
      status: "failed",
      message: "Download cancelled.",
    });
  });

  it("handles HTTP 500 error responses in runModelCheck without crashing on non-JSON bodies", async () => {
    const base = await fakeOllama((path, _body, res) => {
      if (path === "/api/tags") return json(res, { models: [{ name: "broken:1b" }] });
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("Internal Server Error: runner crashed");
    });
    const result = await runModelCheck(base, "broken:1b");
    expect(result.passed).toBe(false);
    expect(result.steps[1]?.ok).toBe(false);
    expect(result.steps[1]?.detail).toContain("HTTP 500");
  });

  it("rejects oversized NDJSON lines in runPull to prevent unbounded memory growth", async () => {
    const base = await fakeOllama((_path, _body, res) => {
      res.write("x".repeat(MAX_PULL_LINE_BYTES + 1024));
      res.end();
    });
    const seen: Partial<LocalModelPullState>[] = [];
    await runPull(base, "m:1b", (patch) => seen.push(patch));
    expect(seen.at(-1)).toMatchObject({
      status: "failed",
      message: "Ollama pull stream sent an oversized line.",
    });
  });

  effectIt.effect(
    "prevents cancelPull + immediate re-pull race from clobbering the new active pull to failed",
    () =>
      Effect.gen(function* () {
        const tag = LOCAL_MODEL_CATALOG[0]!.tag;
        const pullResolvers: Array<() => void> = [];
        let callCount = 0;

        const fakeRunPull: typeof runPull = (_base, _tag, setPull, _stallMs, signal) =>
          new Promise<void>((resolve) => {
            const myCall = ++callCount;
            if (myCall === 1) {
              // Simulate slow async abort cleanup on call #1 that fires AFTER call #2 starts.
              signal?.addEventListener("abort", () => {
                pullResolvers.push(() => {
                  setPull({ status: "failed", message: "Download cancelled." });
                  resolve();
                });
              });
            } else {
              setPull({
                status: "pulling",
                completedBytes: 50,
                totalBytes: 100,
                message: "downloading",
              });
              pullResolvers.push(() => {
                setPull({
                  status: "done",
                  completedBytes: 100,
                  totalBytes: 100,
                  message: "success",
                });
                resolve();
              });
            }
          });

        const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
          string: () => Effect.succeed(""),
        } as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"]);

        yield* Effect.gen(function* () {
          const svc = yield* LocalModels.makeWith({ runPullImpl: fakeRunPull });
          // Start pull #1, cancel it, then immediately re-pull the same tag.
          const first = yield* svc.pull(tag);
          expect(first.status).toBe("pulling");

          const cancelled = yield* svc.cancelPull!(tag);
          expect(cancelled).toBe(true);

          const second = yield* svc.pull(tag);
          expect(second.status).toBe("pulling");

          // Now fire pull #1's delayed abort callback — it MUST NOT clobber pull #2!
          pullResolvers[0]!();
          yield* Effect.promise(() => Promise.resolve());

          const midStatus = yield* svc.pullStatus;
          expect(midStatus.pulls.find((p) => p.tag === tag)?.status).toBe("pulling");
          expect(midStatus.pulls.find((p) => p.tag === tag)?.completedBytes).toBe(50);

          // Complete pull #2 cleanly.
          pullResolvers[1]!();
          yield* Effect.promise(() => Promise.resolve());

          const finalStatus = yield* svc.pullStatus;
          expect(finalStatus.pulls.find((p) => p.tag === tag)?.status).toBe("done");
        }).pipe(Effect.provide(spawnerLayer));
      }),
  );
});
