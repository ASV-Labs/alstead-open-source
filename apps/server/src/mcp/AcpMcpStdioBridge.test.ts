// The harness asserts raw JSON-RPC wire strings, mirroring the bridge's
// schema-free passthrough.
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  AcpMcpBridgeError,
  callAcpMcpTool,
  normalizeBearerAuthorization,
  parsePublicMcpCliArgs,
  resolvePublicMcpConfig,
  runAcpMcpStdioBridge,
  runPublicMcpCliFastPath,
} from "./AcpMcpStdioBridge.ts";

function makeHarness(responder: (request: Request) => Promise<Response> | Response) {
  const input = new NodeStream.PassThrough();
  const written: Array<string> = [];
  const requests: Array<{ readonly headers: Headers; readonly body: string }> = [];
  const bridge = runAcpMcpStdioBridge({
    endpoint: "http://127.0.0.1:1/mcp",
    authorization: "Bearer bridge-test",
    input,
    output: {
      write: (chunk: string) => {
        written.push(chunk);
      },
    },
    fetchImplementation: async (_url, init) => {
      const request = new Request("http://127.0.0.1:1/mcp", init);
      requests.push({ headers: request.headers, body: String(init?.body ?? "") });
      return responder(request);
    },
  });
  return { input, written, requests, bridge };
}

describe("AcpMcpStdioBridge", () => {
  it.effect("preserves the original transport failure as the typed error cause", () =>
    Effect.gen(function* () {
      const source = new Error("fetch failed");
      const failure = yield* callAcpMcpTool({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        tool: "orchestrator_capabilities",
        arguments: {},
        fetchImplementation: () => Promise.reject(source),
      }).pipe(Effect.asVoid, Effect.flip);

      expect(failure).toBeInstanceOf(AcpMcpBridgeError);
      expect(failure.cause).toBe(source);
    }),
  );

  it.effect("calls one tool through a fresh authenticated MCP session", () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly body: unknown; readonly headers: Headers }> = [];
      const result = yield* callAcpMcpTool({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        tool: "orchestrator_capabilities",
        arguments: {},
        fetchImplementation: async (_url, init) => {
          const headers = new Headers(init?.headers);
          const body: unknown = JSON.parse(String(init?.body ?? "{}"));
          requests.push({ body, headers });
          const request = body as { readonly id?: unknown; readonly method?: unknown };
          if (request.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result:
                request.method === "initialize"
                  ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: {} }
                  : { structuredContent: { providers: ["codex"] } },
            }),
            {
              headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
            },
          );
        },
      });

      expect(result).toEqual({ structuredContent: { providers: ["codex"] } });
      expect(requests).toHaveLength(3);
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[2]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
      expect(requests[2]?.body).toMatchObject({
        method: "tools/call",
        params: { name: "orchestrator_capabilities", arguments: {} },
      });
    }),
  );

  it.effect("forwards requests and replays the session id and protocol version", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness((request) => {
        const body = JSON.parse(String(requests.at(-1)?.body ?? "{}")) as { id?: number };
        void request;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            result: body.id === 1 ? { protocolVersion: "2025-06-18" } : { ok: true },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
          },
        );
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(2);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 1 });
      expect(JSON.parse(written[1]!)).toMatchObject({ id: 2, result: { ok: true } });
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
    }),
  );

  it.effect("acknowledges notifications silently and synthesizes errors for failed requests", () =>
    Effect.gen(function* () {
      let call = 0;
      const { input, written, bridge } = makeHarness(() => {
        call += 1;
        return call === 1
          ? new Response(null, { status: 202 })
          : new Response("upstream broke", { status: 500 });
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)).toMatchObject({
        id: 3,
        error: { code: -32603 },
      });
    }),
  );

  it.effect("emits parse errors for malformed JSON-RPC input", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => new Response(null, { status: 202 }),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end("{not-json}\n");
      yield* Fiber.join(fiber);

      expect(requests).toHaveLength(0);
      expect(JSON.parse(written[0]!)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }),
  );

  it.effect("forwards SSE messages before the HTTP response closes", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      let firstWrite: (() => void) | undefined;
      const firstWritten = new Promise<void>((resolve) => {
        firstWrite = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              firstWrite?.();
            },
          },
          fetchImplementation: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => {
                  resolveResponseController(controller);
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      const responseController = yield* Effect.promise(() => responseControllerReady);
      responseController.enqueue(
        new TextEncoder().encode(
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
        ),
      );
      yield* Effect.promise(() => firstWritten);
      expect(JSON.parse(written[0]!)).toMatchObject({ method: "notifications/progress" });

      responseController.enqueue(
        new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
      );
      responseController.close();
      input.end();
      yield* Fiber.join(fiber);
      expect(written).toHaveLength(2);
    }),
  );

  it.effect("forwards client responses while an SSE request is still open", () =>
    Effect.gen(function* () {
      let responseController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let serverRequestWritten: (() => void) | undefined;
      const serverRequestReachedClient = new Promise<void>((resolve) => {
        serverRequestWritten = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              if (JSON.parse(chunk).id === "server-request-1") serverRequestWritten?.();
            },
          },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly id?: unknown;
              readonly method?: unknown;
              readonly result?: unknown;
            };
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    responseController = controller;
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"jsonrpc":"2.0","id":"server-request-1","method":"elicitation/create","params":{}}\n\n',
                      ),
                    );
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            expect(body).toMatchObject({ id: "server-request-1", result: { action: "accept" } });
            responseController?.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            responseController?.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => serverRequestReachedClient);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "server-request-1", result: { action: "accept" } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(written.map((line) => JSON.parse(line).id)).toEqual(["server-request-1", 7]);
    }),
  );

  it.effect("forwards cancellation while a tool SSE response is still open", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      const methods: Array<string> = [];
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => written.push(chunk) },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly method?: string;
            };
            methods.push(body.method ?? "");
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: resolveResponseController,
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            const controller = await responseControllerReady;
            controller.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            controller.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => responseControllerReady);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(methods).toEqual(["tools/call", "notifications/cancelled"]);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 7, result: {} });
    }),
  );

  it("normalizes raw tokens and existing Bearer headers cleanly", () => {
    expect(normalizeBearerAuthorization("test-token")).toBe("Bearer test-token");
    expect(normalizeBearerAuthorization("Bearer test-token")).toBe("Bearer test-token");
    expect(normalizeBearerAuthorization("  bearer   test-token  ")).toBe("Bearer test-token");
    expect(normalizeBearerAuthorization("   ")).toBe("");
    expect(normalizeBearerAuthorization("Bearer   ")).toBe("");
  });

  it("parses public mcp-bridge and mcp-call CLI arguments", () => {
    expect(
      parsePublicMcpCliArgs([
        "--url",
        "https://host.example/mcp",
        "--token-env=MY_TOKEN",
        "alstead_project_list",
        "{}",
      ]),
    ).toEqual({
      ok: true,
      help: false,
      url: "https://host.example/mcp",
      tokenEnv: "MY_TOKEN",
      positionals: ["alstead_project_list", "{}"],
    });
    expect(parsePublicMcpCliArgs(["--unknown"])).toMatchObject({ ok: false });
    expect(parsePublicMcpCliArgs(["--url"])).toMatchObject({ ok: false });
    expect(parsePublicMcpCliArgs(["--help"])).toMatchObject({ ok: true, help: true });
  });

  it("resolves URL and token strictly from flags and environment variables", () => {
    const resolved = resolvePublicMcpConfig({
      url: "http://127.0.0.1:4123/mcp",
      tokenEnv: "CUSTOM_TOKEN",
      env: { CUSTOM_TOKEN: "demo-tok" },
    });
    expect(resolved).toEqual({
      ok: true,
      endpoint: "http://127.0.0.1:4123/mcp",
      authorization: "Bearer demo-tok",
    });

    const fromDefaults = resolvePublicMcpConfig({
      env: {
        WORKSHOP_MCP_URL: "https://workshop.example/mcp",
        WORKSHOP_MCP_TOKEN: "Bearer demo-tok-2",
      },
    });
    expect(fromDefaults).toEqual({
      ok: true,
      endpoint: "https://workshop.example/mcp",
      authorization: "Bearer demo-tok-2",
    });

    // Loopback http:// hosts are permitted (localhost, 127.0.0.1, ::1).
    expect(
      resolvePublicMcpConfig({
        url: "http://localhost:3773/mcp",
        env: { WORKSHOP_MCP_TOKEN: "demo" },
      }),
    ).toMatchObject({ ok: true, endpoint: "http://localhost:3773/mcp" });
    expect(
      resolvePublicMcpConfig({
        url: "http://[::1]:3773/mcp",
        env: { WORKSHOP_MCP_TOKEN: "demo" },
      }),
    ).toMatchObject({ ok: true, endpoint: "http://[::1]:3773/mcp" });

    // Non-loopback http:// URLs are rejected so bearer tokens never travel in cleartext.
    const remoteHttp = resolvePublicMcpConfig({
      url: "http://workshop.example/mcp?secret=do-not-echo",
      env: { WORKSHOP_MCP_TOKEN: "demo" },
    });
    expect(remoteHttp).toMatchObject({ ok: false });
    if (!remoteHttp.ok) {
      expect(remoteHttp.error).not.toContain("workshop.example");
      expect(remoteHttp.error).not.toContain("do-not-echo");
    }

    expect(
      resolvePublicMcpConfig({
        url: "http://192.168.1.50:3773/mcp",
        env: { WORKSHOP_MCP_TOKEN: "demo" },
      }),
    ).toMatchObject({ ok: false });

    // Invalid URLs do not echo the raw input back in error messages.
    const malformedUrl = resolvePublicMcpConfig({
      url: "not-a-url://secret-query",
      env: { WORKSHOP_MCP_TOKEN: "demo" },
    });
    expect(malformedUrl).toMatchObject({ ok: false });
    if (!malformedUrl.ok) {
      expect(malformedUrl.error).not.toContain("secret-query");
    }

    expect(
      resolvePublicMcpConfig({
        url: "ftp://workshop.example/mcp",
        env: { WORKSHOP_MCP_TOKEN: "demo" },
      }),
    ).toMatchObject({ ok: false });

    expect(
      resolvePublicMcpConfig({
        url: "https://workshop.example/mcp",
        tokenEnv: "MISSING_ENV",
        env: {},
      }),
    ).toMatchObject({ ok: false });
  });

  it("runs public mcp-call and mcp-bridge via env-backed bearer auth without following redirects", async () => {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    let seenAuth: string | null = null;
    const seenRedirects: Array<string | undefined> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization");
      seenRedirects.push(init?.redirect);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly id?: unknown;
        readonly method?: string;
      };
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result:
            body.method === "initialize"
              ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: {} }
              : { structuredContent: { projects: ["demo"] } },
        }),
        { headers: { "content-type": "application/json", "mcp-session-id": "pub-1" } },
      );
    };

    const callCode = await runPublicMcpCliFastPath(
      "mcp-call",
      ["--url", "http://127.0.0.1:4123/mcp", "--token-env", "BOT_TOKEN", "alstead_project_list"],
      {
        env: { BOT_TOKEN: "bot-demo-token" },
        output: { write: (chunk) => stdout.push(chunk) },
        stderr: { write: (chunk) => stderr.push(chunk) },
        fetchImplementation: mockFetch,
      },
    );
    expect(callCode).toBe(0);
    expect(stderr).toEqual([]);
    expect(seenAuth).toBe("Bearer bot-demo-token");
    expect(JSON.parse(stdout[0]!)).toEqual({ structuredContent: { projects: ["demo"] } });

    const bridgeInput = new NodeStream.PassThrough();
    const bridgeStdout: Array<string> = [];
    bridgeInput.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    bridgeInput.end();
    const bridgeCode = await runPublicMcpCliFastPath("mcp-bridge", [], {
      env: {
        ALSTEAD_WORKSHOP_MCP_URL: "http://127.0.0.1:4123/mcp",
        ALSTEAD_WORKSHOP_MCP_TOKEN: "bot-bridge-token",
      },
      input: bridgeInput,
      output: { write: (chunk) => bridgeStdout.push(chunk) },
      stderr: { write: (chunk) => stderr.push(chunk) },
      fetchImplementation: mockFetch,
    });
    expect(bridgeCode).toBe(0);
    expect(seenRedirects.length).toBeGreaterThan(0);
    expect(seenRedirects.every((mode) => mode === "error")).toBe(true);
    expect(JSON.parse(bridgeStdout[0]!)).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-06-18" },
    });
  });

  it("strips =value when reporting unknown CLI flags so secrets are never echoed", async () => {
    const parsed = parsePublicMcpCliArgs(["--token=super-secret-value"]);
    expect(parsed).toEqual({ ok: false, error: "Unknown option: --token" });
    if (!parsed.ok) {
      expect(parsed.error).not.toContain("super-secret-value");
    }

    const stderr: Array<string> = [];
    const exitCode = await runPublicMcpCliFastPath("mcp-bridge", ["--token=super-secret-value"], {
      env: {},
      output: { write: () => {} },
      stderr: { write: (chunk) => stderr.push(chunk) },
    });
    expect(exitCode).toBe(2);
    expect(stderr.join("")).toContain("Unknown option: --token");
    expect(stderr.join("")).not.toContain("super-secret-value");
  });

  it("rejects invalid --token-env names without echoing the invalid value", async () => {
    const rawSecret = "eyJhbGciOiJIUzI1NiJ9.super-secret-payload.sig";
    for (const args of [
      ["--token-env", rawSecret],
      [`--token-env=${rawSecret}`],
      ["--token-env", "123_BAD_NAME"],
    ]) {
      const parsed = parsePublicMcpCliArgs(args);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toContain("valid environment variable name");
        expect(parsed.error).not.toContain(rawSecret);
        expect(parsed.error).not.toContain("123_BAD_NAME");
      }
    }

    const stderr: Array<string> = [];
    const exitCode = await runPublicMcpCliFastPath("mcp-bridge", ["--token-env", rawSecret], {
      env: {},
      output: { write: () => {} },
      stderr: { write: (chunk) => stderr.push(chunk) },
    });
    expect(exitCode).toBe(2);
    expect(stderr.join("")).toContain("valid environment variable name");
    expect(stderr.join("")).not.toContain(rawSecret);
  });
});
