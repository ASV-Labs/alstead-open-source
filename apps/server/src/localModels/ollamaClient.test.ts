// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - a stand-in Ollama server over real HTTP.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type { LocalModelPullState } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ollamaBaseUrl, runModelCheck, runPull } from "./ollamaClient.ts";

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
  it("reads OLLAMA_HOST the way Ollama does", () => {
    expect(ollamaBaseUrl({})).toBe("http://127.0.0.1:11434");
    expect(ollamaBaseUrl({ OLLAMA_HOST: "0.0.0.0" })).toBe("http://127.0.0.1:11434");
    expect(ollamaBaseUrl({ OLLAMA_HOST: "http://localhost:9000" })).toBe("http://localhost:9000");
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
});
