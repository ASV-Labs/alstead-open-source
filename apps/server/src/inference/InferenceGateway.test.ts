// @effect-diagnostics globalFetchInEffect:off -- the test calls the gateway as an outside HTTP client.
// @effect-diagnostics abortControllerInEffect:off -- aborting fetch is how that client disconnects.
import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_TASK_ROUTING_POLICY,
  InferenceServerId,
  type InferenceServerSnapshot,
  MessageId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  type TaskRoutingPolicy,
  ThreadId,
} from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as InferenceRequests from "../persistence/InferenceRequests.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ComputerHardware from "../resourceTelemetry/ComputerHardware.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as InferenceAdmission from "./InferenceAdmission.ts";
import * as InferenceGateway from "./InferenceGateway.ts";
import * as InferenceRouting from "./InferenceRouting.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";
import * as InferenceStops from "./InferenceStops.ts";
import * as LocalComputeTelemetry from "./LocalComputeTelemetry.ts";
import * as TaskModelRouter from "./TaskModelRouter.ts";

const thread = ThreadId.make("thread-1");
const rtx = InferenceServerId.make("rtx");
const spark = InferenceServerId.make("spark1");

const snapshotOf = (
  id: InferenceServerId,
  overrides: Partial<InferenceServerSnapshot> = {},
): InferenceServerSnapshot => ({
  id,
  displayName: id,
  baseUrl: `http://${id}.test/v1`,
  enabled: true,
  status: "ready",
  checkedAt: null,
  models: [{ id: "m", servedContextWindow: 100_000 }],
  apiProtocols: ["chat-completions", "responses"],
  ...overrides,
});

const encoder = new TextEncoder();
const sse = (events: ReadonlyArray<unknown>) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";

const CHAT_STREAM = sse([
  { choices: [{ delta: { role: "assistant" } }] },
  { choices: [{ delta: { content: "Hi" } }] },
  {
    choices: [],
    usage: { prompt_tokens: 15, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } },
  },
]);

// A function-only server answers with the flat name the gateway sent it.
const flatCall = {
  type: "function_call",
  call_id: "c1",
  name: "mcp__alstead__echo_x",
  arguments: "{}",
};
const RESPONSES_STREAM = sse([
  { type: "response.output_item.added", item: flatCall },
  {
    type: "response.completed",
    response: { id: "resp_1", output: [flatCall], usage: { input_tokens: 7, output_tokens: 4 } },
  },
]);

interface Seen {
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}

/** A port that was just freed, so connecting to it is refused. */
const closedPort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as NodeNet.AddressInfo;
        server.close(() => resolve(port));
      });
    }),
);

/** Fake upstreams mounted beside the gateway on one in-process server. */
const makeHarness = Effect.fnUntraced(function* (threads: Layer.Layer<never> = Layer.empty) {
  const seen = yield* Queue.unbounded<Seen>();
  const records = yield* Queue.unbounded<InferenceRequests.InferenceRequestRecord>();
  const hangStarted = yield* Deferred.make<void>();
  // Completing it stands for `thread`'s session stopping, which revokes its own credential.
  const threadStopped = yield* Deferred.make<void>();
  const capture = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const text = request.method === "POST" ? yield* request.text : "";
    yield* Queue.offer(seen, {
      url: request.url,
      headers: request.headers,
      body: text === "" ? undefined : JSON.parse(text),
    });
  });
  const upstream = Layer.mergeAll(
    HttpRouter.add(
      "POST",
      "/up/v1/chat/completions",
      capture.pipe(
        Effect.as(
          HttpServerResponse.text(CHAT_STREAM, {
            contentType: "text/event-stream",
            headers: { "set-cookie": "upstream=1" },
          }),
        ),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/up/v1/responses",
      capture.pipe(
        Effect.as(HttpServerResponse.text(RESPONSES_STREAM, { contentType: "text/event-stream" })),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/up/v1/messages",
      capture.pipe(
        Effect.as(
          HttpServerResponse.jsonUnsafe({
            content: [{ type: "text", text: "Hi" }],
            usage: { input_tokens: 9, cache_read_input_tokens: 1, output_tokens: 3 },
          }),
        ),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/up/v1/models",
      capture.pipe(Effect.as(HttpServerResponse.jsonUnsafe({ object: "list", data: [] }))),
    ),
    HttpRouter.add(
      "POST",
      "/redirect/v1/chat/completions",
      HttpServerResponse.empty({ status: 307, headers: { location: "/up/v1/chat/completions" } }),
    ),
    HttpRouter.add(
      "POST",
      "/loop/v1/chat/completions",
      Effect.as(
        capture,
        HttpServerResponse.stream(
          Stream.concat(
            Stream.range(1, 40).pipe(
              Stream.map(() =>
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "[],".repeat(100) } }] })}\n\n`,
                ),
              ),
            ),
            Stream.never,
          ),
          { contentType: "text/event-stream" },
        ),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/hang/v1/chat/completions",
      Effect.as(
        capture,
        HttpServerResponse.stream(
          Stream.concat(
            // Content but no terminal event: the response is still mid-stream.
            Stream.make(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`,
              ),
            ),
            Stream.fromEffect(Deferred.succeed(hangStarted, undefined)).pipe(
              Stream.flatMap(() => Stream.never),
            ),
          ),
          { contentType: "text/event-stream" },
        ),
      ),
    ),
  );

  // Filled once the server's origin is known; credentials pin their server's settings at issue.
  const tokens: Record<string, McpSessionRegistry.InferenceCaller> = {};
  const services = yield* Layer.build(
    HttpRouter.serve(Layer.mergeAll(InferenceGateway.routeLayer, upstream), {
      disableListenLog: true,
    }).pipe(
      // The test server's own client prefixes its origin; the gateway dials absolute URLs.
      Layer.provide(
        InferenceGateway.layer.pipe(Layer.provide([FetchHttpClient.layer, InferenceRouting.layer])),
      ),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(InferenceStops.layer),
      Layer.provide([
        NodeCrypto.layer,
        Layer.succeed(InferenceRequests.InferenceRequestLog, {
          record: (record) => Queue.offer(records, record).pipe(Effect.asVoid),
          summarize: () => Effect.die("unused"),
          latestForThread: () => Effect.succeed(null),
        }),
        Layer.effect(
          InferenceAdmission.InferenceAdmission,
          InferenceAdmission.__testing.make({
            capacity: () => Effect.succeed(1),
            publish: () => Effect.void,
          }),
        ),
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolveInference: (token) => Effect.succeed(tokens[token]),
          harnessSessionThread: (instanceId, sessionId) =>
            Effect.succeed(instanceId === "opencode" && sessionId === "ses_a" ? thread : undefined),
          threadInferenceRevoked: (threadId) =>
            Effect.succeed(threadId === thread ? Deferred.await(threadStopped) : undefined),
        }),
        Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
          current: Effect.succeed([
            snapshotOf(InferenceServerId.make("rtx"), { models: [{ id: "GLM-5.3-Flash" }] }),
            // Reported ready, so the gateway really dials it and must classify the refusal.
            snapshotOf(InferenceServerId.make("dead")),
          ]),
        }),
        threads,
      ]),
    ),
  );
  const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
  const settings = Context.get(services, ServerSettings.ServerSettingsService);
  const server = (path: string) => ({
    baseUrl: `${origin}/${path}/v1`,
    apiKey: "upstream-secret",
    enabled: true,
  });
  const servers = {
    [InferenceServerId.make("rtx")]: server("up"),
    [InferenceServerId.make("hang")]: server("hang"),
    [InferenceServerId.make("loop")]: server("loop"),
    [InferenceServerId.make("redirect")]: server("redirect"),
    [InferenceServerId.make("dead")]: {
      baseUrl: `http://127.0.0.1:${yield* closedPort}/v1`,
      apiKey: "dead-secret",
      enabled: true,
      fallbackServerId: InferenceServerId.make("rtx"),
    },
  };
  yield* settings.updateSettings({ inferenceServers: servers });
  const caller = (id: string, threadId?: ThreadId) => ({
    serverId: InferenceServerId.make(id),
    pinned: servers[InferenceServerId.make(id)]!,
    revoked: Effect.never,
    ...(threadId === undefined ? {} : { threadId }),
  });
  Object.assign(tokens, {
    "thread-token": caller("rtx", thread),
    "background-token": caller("rtx"),
    "hang-token": caller("hang", thread),
    "loop-token": caller("loop", thread),
    "redirect-token": caller("redirect"),
    "dead-token": caller("dead", thread),
    "opencode-token": { ...caller("rtx"), providerInstanceId: ProviderInstanceId.make("opencode") },
    "opencode-hang-token": {
      ...caller("hang"),
      providerInstanceId: ProviderInstanceId.make("opencode"),
    },
    "other-instance-token": {
      ...caller("rtx"),
      providerInstanceId: ProviderInstanceId.make("opencode_work"),
    },
  });
  const call = (path: string, init: RequestInit = {}) =>
    Effect.promise(() => fetch(`${origin}/inference/${path}`, init));
  const stops = Context.get(services, InferenceStops.InferenceStops);
  return { call, seen, records, hangStarted, threadStopped, settings, stops };
});

const post = (token: string, body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

it.live("stops a looping reply, records why, and refuses the same run's immediate retry", () =>
  Effect.gen(function* () {
    const runId = RunId.make("run-watchdog");
    const { call, records, seen, stops } = yield* makeHarness(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ activeRunId: runId, lineage: {} } as never),
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
      }),
    );
    const body = { model: "m", stream: true, messages: [] };
    const response = yield* call("loop/v1/chat/completions", post("loop-token", body));
    const text = yield* Effect.promise(() => response.text());
    expect(text).toContain(`"type":"t3_watchdog","code":"loop"`);
    expect(yield* Queue.take(records)).toMatchObject({
      status: "failed",
      stopReason: "loop",
      threadId: thread,
      runId,
    });
    expect(yield* stops.latest(thread)).toMatchObject({ reason: "loop", model: "m" });

    const retry = yield* call("loop/v1/chat/completions", post("loop-token", body));
    expect(retry.status).toBe(400);
    expect(yield* Effect.promise(() => retry.text())).toContain("t3_watchdog_stopped");
    expect(yield* Queue.take(records)).toMatchObject({ status: "rejected", stopReason: null });
    expect(yield* Queue.size(seen)).toBe(1);

    // A different request from the same run, such as the user's "Continue", is not a retry.
    const next = yield* call(
      "loop/v1/chat/completions",
      post("loop-token", { ...body, messages: [{ role: "user", content: "Continue" }] }),
    );
    expect(next.status).toBe(200);
    yield* Effect.promise(() => next.text());
    expect((yield* Queue.take(records)).status).toBe("failed");
    expect(yield* Queue.size(seen)).toBe(2);

    // A later request of the run completing means the run recovered: the notice goes.
    expect(yield* stops.latest(thread)).not.toBeNull();
    const recovered = yield* call(
      "rtx/v1/chat/completions",
      post("thread-token", { ...body, messages: [{ role: "user", content: "Try again" }] }),
    );
    yield* Effect.promise(() => recovered.text());
    expect((yield* Queue.take(records)).status).toBe("completed");
    expect(yield* stops.latest(thread)).toBeNull();
  }),
);

it.live("streams chat completions with only the server's key and records usage", () =>
  Effect.gen(function* () {
    const { call, seen, records } = yield* makeHarness();
    const response = yield* call(
      "rtx/v1/chat/completions",
      post(
        "thread-token",
        { model: "GLM-5.3-Flash", stream: true, messages: [] },
        { cookie: "t3=session", "x-api-key": "thread-token" },
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(yield* Effect.promise(() => response.text())).toBe(CHAT_STREAM);

    const upstream = yield* Queue.take(seen);
    expect(upstream.headers.authorization).toBe("Bearer upstream-secret");
    expect(upstream.headers["x-api-key"]).toBe("upstream-secret");
    expect(upstream.headers.cookie).toBeUndefined();
    expect(upstream.body).toEqual({
      model: "GLM-5.3-Flash",
      stream: true,
      messages: [],
      stream_options: { include_usage: true },
    });

    const record = yield* Queue.take(records);
    expect(record).toMatchObject({
      serverId: "rtx",
      model: "GLM-5.3-Flash",
      threadId: thread,
      purpose: "interactive",
      status: "completed",
      promptTokens: 15,
      cachedPromptTokens: 3,
      completionTokens: 2,
    });
    expect(record.queueWaitMs).toBeTypeOf("number");
    expect(record.ttftMs).toBeTypeOf("number");
  }),
);

it.live("sends namespace tools as flat functions and restores the namespace on calls", () =>
  Effect.gen(function* () {
    const { call, seen, records } = yield* makeHarness();
    const echo = { type: "function", name: "echo_x", parameters: {} };
    const response = yield* call(
      "rtx/v1/responses",
      post("thread-token", {
        model: "GLM-5.3-Flash",
        stream: true,
        tools: [{ type: "namespace", name: "mcp__alstead", tools: [echo] }],
        input: [],
      }),
    );
    const restored = { ...flatCall, namespace: "mcp__alstead", name: "echo_x" };
    expect(yield* Effect.promise(() => response.text())).toBe(
      sse([
        { type: "response.output_item.added", item: restored },
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            output: [restored],
            usage: { input_tokens: 7, output_tokens: 4 },
          },
        },
      ]),
    );
    expect((yield* Queue.take(seen)).body).toMatchObject({
      tools: [{ ...echo, name: "mcp__alstead__echo_x" }],
    });
    expect(yield* Queue.take(records)).toMatchObject({
      status: "completed",
      promptTokens: 7,
      completionTokens: 4,
    });
  }),
);

it.live("reads non-streaming Anthropic usage and attributes background credentials", () =>
  Effect.gen(function* () {
    const { call, records } = yield* makeHarness();
    const response = yield* call("rtx/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "background-token", "content-type": "application/json" },
      body: JSON.stringify({ model: "GLM-5.3-Flash", max_tokens: 10, messages: [] }),
    });
    expect(response.status).toBe(200);
    yield* Effect.promise(() => response.json());
    expect(yield* Queue.take(records)).toMatchObject({
      purpose: "background",
      threadId: null,
      status: "completed",
      promptTokens: 10,
      cachedPromptTokens: 1,
      completionTokens: 3,
      ttftMs: null,
    });
  }),
);

it.live("refuses unknown credentials, other servers, and routes off the allowlist", () =>
  Effect.gen(function* () {
    const { call, seen } = yield* makeHarness();
    const statusOf = (path: string, init: RequestInit) =>
      call(path, init).pipe(Effect.map((response) => response.status));
    expect(yield* statusOf("rtx/v1/chat/completions", post("mcp-token", {}))).toBe(401);
    expect(yield* statusOf("hang/v1/chat/completions", post("thread-token", {}))).toBe(403);
    expect(yield* statusOf("rtx/v1/embeddings", post("thread-token", {}))).toBe(404);
    expect(yield* statusOf("rtx/v1/models", post("thread-token", {}))).toBe(405);
    const models = yield* call("rtx/v1/models", {
      headers: { authorization: "Bearer thread-token" },
    });
    expect(models.status).toBe(200);
    expect((yield* Queue.take(seen)).url).toBe("/up/v1/models");
  }),
);

it.live(
  "keeps a live credential on the URL it was issued for after its server moves or is off",
  () =>
    Effect.gen(function* () {
      const { call, seen, settings } = yield* makeHarness();
      const current = yield* settings.getSettings;
      yield* settings.updateSettings({
        inferenceServers: {
          ...current.inferenceServers,
          [rtx]: {
            ...current.inferenceServers[rtx]!,
            baseUrl: "http://moved.test/v1",
            enabled: false,
          },
        },
      });
      const response = yield* call(
        "rtx/v1/chat/completions",
        post("thread-token", { model: "GLM-5.3-Flash", stream: true, messages: [] }),
      );
      expect(response.status).toBe(200);
      yield* Effect.promise(() => response.text());
      expect((yield* Queue.take(seen)).url).toBe("/up/v1/chat/completions");
    }),
);

it.live("serves a refused primary's request from its fallback over real sockets", () =>
  Effect.gen(function* () {
    const { call, seen, records } = yield* makeHarness();
    const response = yield* call(
      "dead/v1/chat/completions",
      post("dead-token", { model: "GLM-5.3-Flash", stream: true, messages: [] }),
    );
    expect(response.status).toBe(200);
    expect(yield* Effect.promise(() => response.text())).toBe(CHAT_STREAM);
    const upstream = yield* Queue.take(seen);
    expect(upstream.url).toBe("/up/v1/chat/completions");
    expect(upstream.headers.authorization).toBe("Bearer upstream-secret");
    expect(yield* Queue.take(records)).toMatchObject({
      status: "completed",
      serverId: "rtx",
      fallbackFrom: "dead",
    });
  }),
);

it.live("sends a moved server's old key only to its old address, never the new one", () =>
  Effect.gen(function* () {
    const { call, seen, settings } = yield* makeHarness();
    const current = yield* settings.getSettings;
    const before = current.inferenceServers[rtx]!;
    const oldUrl = new URL(before.baseUrl);
    const movedUrl = new URL(before.baseUrl);
    movedUrl.hostname = oldUrl.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1";
    // A move to another origin without retyping the key leaves it empty in settings; same server,
    // another origin by name.
    yield* settings.updateSettings({
      inferenceServers: {
        ...current.inferenceServers,
        [rtx]: { ...before, baseUrl: movedUrl.toString(), apiKey: "" },
      },
    });
    const pinned = yield* call(
      "rtx/v1/chat/completions",
      post("thread-token", { model: "GLM-5.3-Flash", stream: true, messages: [] }),
    );
    yield* Effect.promise(() => pinned.text());
    const old = yield* Queue.take(seen);
    expect(old.headers.host).toBe(oldUrl.host);
    expect(old.headers.authorization).toBe("Bearer upstream-secret");

    // The fallback is read from current settings: the new address, and no key.
    const fallback = yield* call(
      "dead/v1/chat/completions",
      post("dead-token", { model: "GLM-5.3-Flash", stream: true, messages: [] }),
    );
    yield* Effect.promise(() => fallback.text());
    const moved = yield* Queue.take(seen);
    expect(moved.headers.host).toBe(movedUrl.host);
    expect(moved.headers.authorization).toBeUndefined();
    expect(moved.headers["x-api-key"]).toBeUndefined();
  }),
);

it.live("answers an upstream redirect with an error instead of following it", () =>
  Effect.gen(function* () {
    const { call, seen, records } = yield* makeHarness();
    const response = yield* call(
      "redirect/v1/chat/completions",
      post("redirect-token", { model: "m", stream: true }),
    );
    expect(response.status).toBe(502);
    expect((yield* Queue.take(records)).status).toBe("failed");
    expect(yield* Queue.size(seen)).toBe(0);
  }),
);

it.live("records a client disconnect mid-stream and frees the slot", () =>
  Effect.gen(function* () {
    const { call, records, hangStarted } = yield* makeHarness();
    const abort = new AbortController();
    const response = yield* call("hang/v1/chat/completions", {
      ...post("hang-token", { model: "m", stream: true }),
      signal: abort.signal,
    });
    const reader = response.body!.getReader();
    yield* Effect.promise(() => reader.read());
    yield* Deferred.await(hangStarted);
    abort.abort();
    const record = yield* Queue.take(records);
    expect(record.status).toBe("cancelled");
    expect(record.ttftMs).toBeTypeOf("number");

    // Capacity is one, so this is admitted only if the cancelled request released its slot.
    const again = new AbortController();
    const next = yield* call("hang/v1/chat/completions", {
      ...post("hang-token", { model: "m", stream: true }),
      signal: again.signal,
    });
    expect(next.status).toBe(200);
    again.abort();
    expect((yield* Queue.take(records)).status).toBe("cancelled");
  }),
);

it.live("attributes a request to its active run, its delegating run and its scheduled origin", () =>
  Effect.gen(function* () {
    const runId = RunId.make("run-1");
    const userMessageId = MessageId.make("message-1");
    const { call, records } = yield* makeHarness(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({
            activeRunId: runId,
            lineage: { relationshipToParent: "subagent" },
          } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [{ id: runId, userMessageId }],
            messages: [{ id: userMessageId, scheduledTaskId: ScheduledTaskId.make("task-1") }],
            contextTransfers: [
              {
                type: "subagent_spawn",
                status: "consumed",
                targetThreadId: thread,
                sourcePoint: { threadId: "parent", runId: "parent-run" },
              },
            ],
          } as never),
      }),
    );
    const response = yield* call(
      "rtx/v1/chat/completions",
      post("thread-token", { model: "m", stream: true }),
    );
    yield* Effect.promise(() => response.text());
    expect(yield* Queue.take(records)).toMatchObject({
      purpose: "scheduled",
      runId,
      parentRunId: "parent-run",
    });
  }),
);

it.live("attributes a shared harness's request to its session's thread, within its instance", () =>
  Effect.gen(function* () {
    const runId = RunId.make("run-1");
    const { call, seen, records } = yield* makeHarness(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ activeRunId: runId, lineage: {} } as never),
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
      }),
    );
    const send = (token: string, sessionId: string) =>
      call(
        "rtx/v1/chat/completions",
        post(token, { model: "m", stream: true }, { "x-opencode-session-id": sessionId }),
      ).pipe(Effect.flatMap((response) => Effect.promise(() => response.text())));

    yield* send("opencode-token", "ses_a");
    expect((yield* Queue.take(seen)).headers["x-opencode-session-id"]).toBeUndefined();
    expect(yield* Queue.take(records)).toMatchObject({
      threadId: thread,
      runId,
      purpose: "interactive",
    });
    for (const [token, sessionId] of [
      ["other-instance-token", "ses_a"],
      ["opencode-token", "ses_unknown"],
    ] as const) {
      yield* send(token, sessionId);
      expect(yield* Queue.take(records)).toMatchObject({
        threadId: null,
        runId: null,
        purpose: "interactive",
      });
    }
  }),
);

it.live("stops a shared harness's request when the thread it was attributed to stops", () =>
  Effect.gen(function* () {
    const { call, records, hangStarted, threadStopped } = yield* makeHarness();
    const response = yield* call(
      "hang/v1/chat/completions",
      post(
        "opencode-hang-token",
        { model: "m", stream: true },
        { "x-opencode-session-id": "ses_a" },
      ),
    );
    const reader = response.body!.getReader();
    yield* Effect.promise(() => reader.read());
    yield* Deferred.await(hangStarted);
    // The instance's credential stays live; only the thread's session ended.
    yield* Deferred.succeed(threadStopped, undefined);
    expect(yield* Queue.take(records)).toMatchObject({ threadId: thread, status: "cancelled" });
    yield* Effect.promise(() => reader.cancel());
  }),
);

interface Exchange {
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
  readonly aborted: Deferred.Deferred<void>;
  readonly reply: Deferred.Deferred<Response, Error>;
}

/** A web response whose body the test writes to, chunk by chunk. */
const controlledBody = (init: ResponseInit = {}) => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (control) => {
      controller = control;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      ...init,
    }),
    push: (text: string) => Effect.sync(() => controller.enqueue(encoder.encode(text))),
    end: Effect.sync(() => controller.close()),
    fail: Effect.sync(() => controller.error(new Error("upstream reset"))),
  };
};

interface LifecycleOptions {
  readonly fallback?: boolean;
  readonly snapshots?: ReadonlyArray<InferenceServerSnapshot>;
  readonly watchdog?: { readonly enabled?: boolean };
  /** Holds every request log write until it completes, like a busy database. */
  readonly logWrites?: Deferred.Deferred<void>;
}

const connectionError = (code: string) =>
  Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

const makeLifecycle = Effect.fnUntraced(function* (options: LifecycleOptions = {}) {
  const exchanges = yield* Queue.unbounded<Exchange>();
  const records = yield* Queue.unbounded<InferenceRequests.InferenceRequestRecord>();
  const queued = yield* Queue.unbounded<InferenceServerId>();
  const gate = yield* Deferred.make<void>();
  const revoke = yield* Deferred.make<void>();
  const gates: Record<string, Deferred.Deferred<void>> = {
    [rtx]: gate,
    [spark]: yield* Deferred.make<void>(),
  };
  const releases: Record<string, number> = {};
  const snapshots = { current: options.snapshots ?? [snapshotOf(rtx), snapshotOf(spark)] };

  const upstream = HttpClient.make((request, url, signal) =>
    Effect.gen(function* () {
      const aborted = yield* Deferred.make<void>();
      if (signal.aborted) Deferred.doneUnsafe(aborted, Exit.void);
      signal.addEventListener("abort", () => Deferred.doneUnsafe(aborted, Exit.void));
      const reply = yield* Deferred.make<Response, Error>();
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      yield* Queue.offer(exchanges, {
        url: url.toString(),
        headers: request.headers,
        body,
        aborted,
        reply,
      });
      const response = yield* Deferred.await(reply).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause }),
            }),
        ),
      );
      return HttpClientResponse.fromWeb(request, response);
    }),
  );

  const rtxConfig = {
    baseUrl: "http://rtx.test/v1",
    apiKey: "rtx-key",
    enabled: true,
    ...(options.watchdog === undefined ? {} : { watchdog: options.watchdog }),
    ...(options.fallback === true ? { fallbackServerId: spark } : {}),
  };
  const requestLog = Layer.succeed(InferenceRequests.InferenceRequestLog, {
    record: (record) =>
      (options.logWrites === undefined ? Effect.void : Deferred.await(options.logWrites)).pipe(
        Effect.andThen(Queue.offer(records, record)),
        Effect.asVoid,
      ),
    summarize: () => Effect.die("unused"),
    latestForThread: () => Effect.succeed(null),
  });
  const gateway = yield* Layer.build(
    InferenceGateway.layer.pipe(
      Layer.provide(InferenceRouting.layer),
      Layer.provide([
        Layer.succeed(HttpClient.HttpClient, upstream),
        ServerSettings.layerTest({
          inferenceServers: {
            [rtx]: rtxConfig,
            [spark]: { baseUrl: "http://spark1.test/v1", apiKey: "spark-key", enabled: true },
          },
        }),
        Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
          current: Effect.sync(() => snapshots.current),
        }),
        InferenceStops.layer.pipe(Layer.provideMerge(requestLog)),
        NodeCrypto.layer,
        Layer.succeed(InferenceAdmission.InferenceAdmission, {
          // Mirrors the real queue: enqueueing is the acquire, waiting for a slot is interruptible.
          admit: (ticket) =>
            Effect.acquireRelease(Queue.offer(queued, ticket.serverId), () =>
              Effect.sync(() => {
                releases[ticket.serverId] = (releases[ticket.serverId] ?? 0) + 1;
              }),
            ).pipe(Effect.andThen(Deferred.await(gates[ticket.serverId]!))),
        }),
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolveInference: () =>
            Effect.succeed({
              serverId: rtx,
              pinned: rtxConfig,
              threadId: thread,
              revoked: Deferred.await(revoke),
            }),
        }),
      ]),
    ),
  ).pipe(Effect.map((context) => Context.get(context, InferenceGateway.InferenceGateway)));

  /** Starts a request the way the HTTP server does: in a request scope the test closes. */
  const start = Effect.fnUntraced(function* (
    body: unknown = { model: "m", stream: true },
    route = "chat/completions",
  ) {
    const requestScope = yield* Scope.make();
    const handler = yield* gateway
      .handle(
        HttpServerRequest.fromWeb(
          new Request(`http://gateway.test/inference/rtx/v1/${route}`, {
            method: "POST",
            headers: { authorization: "Bearer thread-token", "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      )
      .pipe(Scope.provide(requestScope), Effect.forkChild({ startImmediately: true }));
    /** The client went away: the server interrupts the handler and closes the request scope. */
    const disconnect = Fiber.interrupt(handler).pipe(
      Effect.andThen(Scope.close(requestScope, Exit.void)),
    );
    /** Answers the request upstream and plays the client reading the whole response. */
    const serve = Effect.fnUntraced(function* (exchange: Exchange, response: Response) {
      yield* Deferred.succeed(exchange.reply, response);
      const sent = yield* Fiber.join(handler);
      yield* Stream.runDrain(bodyText(sent));
      yield* Scope.close(requestScope, Exit.void);
      return sent;
    });
    return { handler, requestScope, disconnect, serve };
  });

  /** Exactly one terminal record and one admission release per server tried. */
  const settledOnce = Effect.fnUntraced(function* (
    expectedReleases: Record<string, number> = { [rtx]: 1 },
  ) {
    const record = yield* Queue.take(records);
    expect(yield* Queue.size(records)).toBe(0);
    expect(releases).toEqual(expectedReleases);
    return record;
  });

  return { start, exchanges, queued, gate, gates, snapshots, records, settledOnce, revoke };
});

const bodyText = (response: HttpServerResponse.HttpServerResponse) =>
  (response.body._tag === "Stream" ? response.body.stream : Stream.empty).pipe(Stream.orDie);

it.effect("a client leaving while queued settles once and never dispatches", () =>
  Effect.gen(function* () {
    const { start, exchanges, queued, settledOnce } = yield* makeLifecycle();
    const { disconnect } = yield* start();
    yield* Queue.take(queued);
    yield* disconnect;
    expect((yield* settledOnce()).status).toBe("cancelled");
    expect(yield* Queue.size(exchanges)).toBe(0);
  }),
);

it.effect("a client leaving while upstream headers are pending aborts the upstream", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { disconnect } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    yield* disconnect;
    yield* Deferred.await(exchange.aborted);
    expect((yield* settledOnce()).status).toBe("cancelled");
  }),
);

it.effect("stops a server that holds back its headers past the first-content limit", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    yield* TestClock.adjust("5 minutes");
    expect((yield* Fiber.join(handler)).status).toBe(504);
    yield* Deferred.await(exchange.aborted);
    expect((yield* settledOnce()).status).toBe("failed");
  }),
);

it.effect("a client gone before the body is subscribed releases the lease and aborts", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    yield* Deferred.succeed(exchange.reply, controlledBody().response);
    expect((yield* Fiber.join(handler)).status).toBe(200);
    // A destroyed response is never written: the server closes the scope without reading the body.
    yield* Scope.close(requestScope, Exit.void);
    yield* Deferred.await(exchange.aborted);
    expect((yield* settledOnce()).status).toBe("cancelled");
  }),
);

it.effect("stops a stream that goes idle after content", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const received = yield* Queue.unbounded<Uint8Array>();
    const writer = yield* Stream.runForEach(bodyText(yield* Fiber.join(handler)), (chunk) =>
      Queue.offer(received, chunk),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* upstream.push(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Started." } }] })}\n\n`,
    );
    yield* Queue.take(received);
    yield* TestClock.adjust("5 minutes");
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(writer);
    expect(new TextDecoder().decode(yield* Queue.take(received))).toContain(
      `"type":"t3_watchdog","code":"idle"`,
    );
    yield* Scope.close(requestScope, Exit.void);
    yield* Deferred.await(exchange.aborted);
    expect(yield* settledOnce()).toMatchObject({ status: "failed", stopReason: "idle" });
  }),
);

it.effect("stops a slow-trickle stream once it exceeds the 2-hour max-duration ceiling", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const received = yield* Queue.unbounded<string>();
    const writer = yield* Stream.runForEach(bodyText(yield* Fiber.join(handler)), (chunk) =>
      Queue.offer(received, new TextDecoder().decode(chunk)),
    ).pipe(Effect.forkChild({ startImmediately: true }));

    // Trickle 1 chunk every 4 minutes (never idle >5m) past the 2-hour max-duration ceiling.
    for (let step = 0; step < 30; step++) {
      yield* upstream.push(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `tick-${step} ` } }] })}\n\n`,
      );
      yield* Queue.take(received);
      yield* TestClock.adjust("4 minutes");
    }
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(writer);

    const trailing = yield* Queue.takeAll(received);
    expect(trailing.join("")).toContain(`"type":"t3_watchdog","code":"max-duration"`);
    yield* Scope.close(requestScope, Exit.void);
    yield* Deferred.await(exchange.aborted);
    expect(yield* settledOnce()).toMatchObject({ status: "failed", stopReason: "max-duration" });
  }),
);

it.effect("stops a request whose server sends nothing before its first content", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    yield* TestClock.adjust("5 minutes");
    const response = yield* Fiber.join(handler);
    expect(response.status).toBe(504);
    yield* Scope.close(requestScope, Exit.void);
    yield* Deferred.await(exchange.aborted);
    expect(yield* settledOnce()).toMatchObject({ status: "failed", stopReason: "idle" });
  }),
);

it.effect("waits out a cold model's slow first token and a tool call an engine sends whole", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const received = yield* Queue.unbounded<string>();
    const writer = yield* Stream.runForEach(bodyText(yield* Fiber.join(handler)), (chunk) =>
      Queue.offer(received, new TextDecoder().decode(chunk)),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    // Loading and prefilling: nothing for almost the whole first-content limit.
    yield* TestClock.adjust("290 seconds");
    // A tool call whose arguments repeat, each piece well inside the idle limit.
    const piece = JSON.stringify({
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { arguments: "[],".repeat(100) } }] } },
      ],
    });
    for (let index = 0; index < 40; index++) {
      yield* upstream.push(`data: ${piece}\n\n`);
      yield* Queue.take(received);
      yield* TestClock.adjust("90 seconds");
    }
    // An engine that sends a tool call only once it is whole (Ollama) is silent while the model
    // writes it: almost five minutes here, after the reply has started.
    yield* TestClock.adjust("200 seconds");
    yield* upstream.push(`data: ${piece}\n\n`);
    yield* Queue.take(received);
    yield* upstream.push(
      `data: ${JSON.stringify({ choices: [{ finish_reason: "tool_calls" }] })}\n\n`,
    );
    yield* upstream.push("data: [DONE]\n\n");
    yield* upstream.end;
    yield* Fiber.join(writer);
    const rest: Array<string> = [];
    while ((yield* Queue.size(received)) > 0) rest.push(yield* Queue.take(received));
    expect(rest.join("")).not.toContain("t3_watchdog");
    yield* Scope.close(requestScope, Exit.void);
    expect(yield* settledOnce()).toMatchObject({ status: "completed", stopReason: null });
  }),
);

it.effect("a client leaving mid-stream aborts the upstream and settles once", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const response = yield* Fiber.join(handler);
    const received = yield* Queue.unbounded<Uint8Array>();
    const writer = yield* Stream.runForEach(bodyText(response), (chunk) =>
      Queue.offer(received, chunk),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* upstream.push(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`);
    yield* Queue.take(received);
    yield* Fiber.interrupt(writer);
    yield* Scope.close(requestScope, Exit.void);
    yield* Deferred.await(exchange.aborted);
    const record = yield* settledOnce();
    expect(record.status).toBe("cancelled");
    expect(record.ttftMs).toBeTypeOf("number");
  }),
);

it.effect("a client abort racing an upstream error records one terminal state", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const writer = yield* Stream.runDrain(bodyText(yield* Fiber.join(handler))).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* upstream.fail;
    yield* Fiber.interrupt(writer);
    yield* Scope.close(requestScope, Exit.void);
    expect(["failed", "cancelled"]).toContain((yield* settledOnce()).status);
  }),
);

it.effect("a client abort racing body completion records one terminal state", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const writer = yield* Stream.runDrain(bodyText(yield* Fiber.join(handler))).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* upstream.push(CHAT_STREAM);
    yield* upstream.end;
    yield* Fiber.interrupt(writer);
    yield* Scope.close(requestScope, Exit.void);
    expect(["completed", "cancelled"]).toContain((yield* settledOnce()).status);
  }),
);

it.effect("a completed request settles once with its usage", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const writer = yield* Stream.runDrain(bodyText(yield* Fiber.join(handler))).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* upstream.push(CHAT_STREAM);
    yield* upstream.end;
    yield* Fiber.join(writer);
    yield* Scope.close(requestScope, Exit.void);
    expect(yield* settledOnce()).toMatchObject({
      status: "completed",
      promptTokens: 15,
      cachedPromptTokens: 3,
    });
  }),
);

it.effect("leaves repetitive streams alone when the model server opts out", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle({
      watchdog: { enabled: false },
    });
    yield* Deferred.succeed(gate, undefined);
    const { serve } = yield* start();
    const repetitive = sse(
      Array.from({ length: 40 }, () => ({
        choices: [{ delta: { content: "[],".repeat(100) } }],
      })),
    );
    const response = new Response(repetitive, {
      headers: { "content-type": "text/event-stream" },
    });
    expect((yield* serve(yield* Queue.take(exchanges), response)).status).toBe(200);
    expect((yield* settledOnce()).status).toBe("completed");
  }),
);

it.effect("a slow request log never holds up the end of a reply", () =>
  Effect.gen(function* () {
    const logWrites = yield* Deferred.make<void>();
    const { start, exchanges, gate, records, settledOnce } = yield* makeLifecycle({ logWrites });
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const writer = yield* Stream.runDrain(bodyText(yield* Fiber.join(handler))).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* upstream.push(CHAT_STREAM);
    yield* upstream.end;
    // The client has the whole reply while the row is still waiting on the database.
    yield* Fiber.join(writer);
    yield* Scope.close(requestScope, Exit.void);
    expect(yield* Queue.size(records)).toBe(0);
    yield* Deferred.succeed(logWrites, undefined);
    expect((yield* settledOnce()).status).toBe("completed");
  }),
);

const chatResponse = () =>
  new Response(CHAT_STREAM, { headers: { "content-type": "text/event-stream" } });

it.effect("fails over to the fallback with its own URL and key when the primary refuses", () =>
  Effect.gen(function* () {
    const { start, exchanges, gates, settledOnce } = yield* makeLifecycle({ fallback: true });
    yield* Deferred.succeed(gates[rtx]!, undefined);
    yield* Deferred.succeed(gates[spark]!, undefined);
    const { serve } = yield* start();
    const refused = yield* Queue.take(exchanges);
    expect(refused.url).toBe("http://rtx.test/v1/chat/completions");
    yield* Deferred.fail(refused.reply, connectionError("ECONNREFUSED"));
    const fallback = yield* Queue.take(exchanges);
    expect(fallback.url).toBe("http://spark1.test/v1/chat/completions");
    expect(fallback.headers.authorization).toBe("Bearer spark-key");
    expect((yield* serve(fallback, chatResponse())).status).toBe(200);
    expect(yield* settledOnce({ [rtx]: 1, [spark]: 1 })).toMatchObject({
      status: "completed",
      serverId: spark,
      fallbackFrom: rtx,
    });
  }),
);

it.effect("never replays a request that failed after it was dispatched", () =>
  Effect.gen(function* () {
    const { start, exchanges, gates, settledOnce } = yield* makeLifecycle({ fallback: true });
    yield* Deferred.succeed(gates[rtx]!, undefined);
    const { handler } = yield* start();
    yield* Deferred.fail((yield* Queue.take(exchanges)).reply, connectionError("ECONNRESET"));
    expect((yield* Fiber.join(handler)).status).toBe(502);
    expect(yield* settledOnce()).toMatchObject({ status: "failed", serverId: rtx });
    expect(yield* Queue.size(exchanges)).toBe(0);
  }),
);

it.effect("skips a primary the registry does not report ready", () =>
  Effect.gen(function* () {
    const { start, exchanges, gates, settledOnce } = yield* makeLifecycle({
      fallback: true,
      snapshots: [snapshotOf(rtx, { status: "unreachable" }), snapshotOf(spark)],
    });
    yield* Deferred.succeed(gates[spark]!, undefined);
    const { serve } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    expect(exchange.url).toBe("http://spark1.test/v1/chat/completions");
    yield* serve(exchange, chatResponse());
    expect((yield* settledOnce({ [spark]: 1 })).fallbackFrom).toBe(rtx);
  }),
);

it.effect("waits on a busy primary instead of overflowing to an idle fallback", () =>
  Effect.gen(function* () {
    const { start, exchanges, queued, gates, settledOnce } = yield* makeLifecycle({
      fallback: true,
    });
    yield* Deferred.succeed(gates[spark]!, undefined);
    const { serve } = yield* start();
    expect(yield* Queue.take(queued)).toBe(rtx);
    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.size(queued)).toBe(0);
    yield* Deferred.succeed(gates[rtx]!, undefined);
    const exchange = yield* Queue.take(exchanges);
    expect(exchange.url).toBe("http://rtx.test/v1/chat/completions");
    yield* serve(exchange, chatResponse());
    expect((yield* settledOnce()).fallbackFrom).toBeNull();
  }),
);

it.effect("pins a previous_response_id to the server that issued it, or refuses", () =>
  Effect.gen(function* () {
    const { start, exchanges, gates, snapshots, records } = yield* makeLifecycle({
      fallback: true,
      snapshots: [snapshotOf(rtx, { status: "unreachable" }), snapshotOf(spark)],
    });
    yield* Deferred.succeed(gates[rtx]!, undefined);
    yield* Deferred.succeed(gates[spark]!, undefined);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

    const first = yield* start({ model: "m", input: "hi" }, "responses");
    const issued = yield* Queue.take(exchanges);
    expect(issued.url).toBe("http://spark1.test/v1/responses");
    yield* first.serve(issued, json({ id: "resp_1", usage: { input_tokens: 3 } }));
    yield* Queue.take(records);

    snapshots.current = [snapshotOf(rtx), snapshotOf(spark, { status: "unreachable" })];
    const pinned = yield* start(
      { model: "m", input: "more", previous_response_id: "resp_1" },
      "responses",
    );
    const refused = yield* Fiber.join(pinned.handler);
    expect(refused.status).toBe(503);
    expect(yield* Queue.size(exchanges)).toBe(0);
    expect((yield* Queue.take(records)).status).toBe("rejected");
  }),
);

it.effect("fingerprints only the static prefix, independent of key order", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, records } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const hashOf = Effect.fnUntraced(function* (body: unknown) {
      const { serve } = yield* start(body);
      yield* serve(yield* Queue.take(exchanges), chatResponse());
      return (yield* Queue.take(records)).staticPrefixHash;
    });
    const system = { role: "system", content: "You are the agent." };
    const tool = { type: "function", function: { name: "read", parameters: {} } };
    const first = yield* hashOf({
      model: "m",
      stream: true,
      messages: [system, { role: "user", content: "one" }],
      tools: [tool],
    });
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(
      yield* hashOf({
        tools: [{ function: { parameters: {}, name: "read" }, type: "function" }],
        messages: [system, { role: "user", content: "two" }, { role: "assistant", content: "x" }],
        stream: true,
        model: "m",
      }),
    ).toBe(first);
    expect(
      yield* hashOf({ model: "m", stream: true, messages: [system], tools: [tool, tool] }),
    ).not.toBe(first);
  }),
);

it.effect("a stopped session's queued request is cancelled without being sent", () =>
  Effect.gen(function* () {
    const { start, exchanges, queued, settledOnce, revoke } = yield* makeLifecycle();
    const { handler } = yield* start();
    yield* Queue.take(queued);
    yield* Deferred.succeed(revoke, undefined);
    expect((yield* Fiber.join(handler)).status).toBe(409);
    expect((yield* settledOnce()).status).toBe("cancelled");
    expect(yield* Queue.size(exchanges)).toBe(0);
  }),
);

it.effect("a stopped session aborts its upstream request mid-stream", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce, revoke } = yield* makeLifecycle();
    yield* Deferred.succeed(gate, undefined);
    const { handler, requestScope } = yield* start();
    const exchange = yield* Queue.take(exchanges);
    const upstream = controlledBody();
    yield* Deferred.succeed(exchange.reply, upstream.response);
    const response = yield* Fiber.join(handler);
    const received = yield* Queue.unbounded<Uint8Array>();
    const writer = yield* Stream.runForEach(bodyText(response), (chunk) =>
      Queue.offer(received, chunk),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* upstream.push(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`);
    yield* Queue.take(received);
    yield* Deferred.succeed(revoke, undefined);
    yield* Deferred.await(exchange.aborted);
    yield* Fiber.join(writer);
    yield* Scope.close(requestScope, Exit.void);
    expect((yield* settledOnce()).status).toBe("cancelled");
  }),
);

it.effect("never puts the server's key or the prompt and reply text in logs or records", () => {
  const logged: Array<string> = [];
  const capture = Logger.make((options) => {
    logged.push(
      JSON.stringify({
        message: options.message,
        cause: String(options.cause),
        annotations: options.fiber.getRef(References.CurrentLogAnnotations),
      }),
    );
  });
  return Effect.gen(function* () {
    const { start, exchanges, gates, records } = yield* makeLifecycle({ fallback: true });
    yield* Deferred.succeed(gates[rtx]!, undefined);
    yield* Deferred.succeed(gates[spark]!, undefined);
    const prompt = { role: "user", content: "secret project plans" };
    // One request served after a refused primary, one that fails after dispatch.
    const served = yield* start({ model: "m", stream: true, messages: [prompt] });
    yield* Deferred.fail((yield* Queue.take(exchanges)).reply, connectionError("ECONNREFUSED"));
    yield* served.serve(yield* Queue.take(exchanges), chatResponse());
    const failed = yield* start({ model: "m", stream: true, messages: [prompt] });
    yield* Deferred.fail((yield* Queue.take(exchanges)).reply, connectionError("ECONNRESET"));
    const failure = yield* Fiber.join(failed.handler);
    expect(failure.status).toBe(502);
    const failureBody =
      failure.body._tag === "Uint8Array" ? new TextDecoder().decode(failure.body.body) : "";
    expect(failureBody).toContain("Could not reach the model server.");
    const written = [
      JSON.stringify(yield* Queue.take(records)),
      JSON.stringify(yield* Queue.take(records)),
      failureBody,
      ...logged,
    ].join("\n");
    for (const secret of ["rtx-key", "spark-key", "thread-token", "secret project plans", "Hi"]) {
      expect(written).not.toContain(secret);
    }
  }).pipe(
    Effect.provide(Logger.layer([capture], { mergeWithExisting: false })),
    Effect.provideService(References.MinimumLogLevel, "All"),
  );
});

it.effect("fails fast within 10s via pre-flight health check when an unready endpoint hangs", () =>
  Effect.gen(function* () {
    const { start, exchanges, gate, settledOnce } = yield* makeLifecycle({
      snapshots: [snapshotOf(rtx, { status: "unreachable" })],
    });
    yield* Deferred.succeed(gate, undefined);
    const { handler } = yield* start();
    // Pre-flight GET /models is issued before POST /chat/completions and hangs.
    const preflight = yield* Queue.take(exchanges);
    expect(preflight.url).toContain("/models");
    // Advance only 10 seconds (NOT 5 minutes!) and verify fast-fail with exact cause.
    yield* TestClock.adjust("10 seconds");
    const response = yield* Fiber.join(handler);
    expect(response.status).toBe(504);
    const body =
      response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : "";
    expect(body).toContain("preflight_timeout");
    expect(body).toContain("timed out after 10s");
    expect((yield* settledOnce({})).status).toBe("failed");
  }),
);

// ---------------------------------------------------------------------------
// Auto-JEV Live Task-Aware Model Switching & Routing Transparency
// ---------------------------------------------------------------------------

const QUICK_MODEL = "qwen3.5-9b-quick:q4km";
const CODE_MODEL = "qwen3-coder:30b";
const DEEP_MODEL = "orcarouter/Qwen4-35B-A3B-abliterated:latest";
const VISION_MODEL = "gemma4-vision:26b";

const makeAutoJevHarness = Effect.fnUntraced(function* (options?: {
  readonly policy?: Partial<TaskRoutingPolicy>;
  readonly snapshots?: ReadonlyArray<InferenceServerSnapshot>;
  readonly upstreamResponseHeaders?: Readonly<Record<string, string>>;
  readonly totalMemoryGb?: number;
  readonly freeMemoryGb?: number;
  readonly loadedPsModels?: ReadonlyArray<{
    readonly name: string;
    readonly size?: number;
    readonly size_vram?: number;
  }>;
}) {
  const seen = yield* Queue.unbounded<Seen>();
  const records = yield* Queue.unbounded<InferenceRequests.InferenceRequestRecord>();
  const rtxServerConfig = {
    baseUrl: "http://rtx.test/v1",
    apiKey: "rtx-secret-key",
    enabled: true,
  };
  const sparkServerConfig = {
    baseUrl: "http://spark1.test/v1",
    apiKey: "spark-secret-key",
    enabled: true,
  };

  const defaultSnapshots: ReadonlyArray<InferenceServerSnapshot> = [
    snapshotOf(rtx, {
      engine: "Ollama",
      models: [
        { id: QUICK_MODEL, servedContextWindow: 100_000 },
        { id: CODE_MODEL, servedContextWindow: 100_000 },
        { id: DEEP_MODEL, servedContextWindow: 100_000 },
        {
          id: VISION_MODEL,
          servedContextWindow: 100_000,
          capabilities: { image: { supported: true, source: "reported" } },
        },
      ],
    }),
  ];
  const snapshots = options?.snapshots ?? defaultSnapshots;

  const upstream = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      yield* Queue.offer(seen, {
        url: url.toString(),
        headers: request.headers,
        body,
      });
      const responseStream = url.pathname.endsWith("/responses") ? RESPONSES_STREAM : CHAT_STREAM;
      return HttpClientResponse.fromWeb(
        request,
        new Response(responseStream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            ...options?.upstreamResponseHeaders,
          },
        }),
      );
    }),
  );

  const initialPolicy: TaskRoutingPolicy = {
    ...DEFAULT_TASK_ROUTING_POLICY,
    laneModels: {
      quick: { serverId: rtx, modelId: QUICK_MODEL },
      code: { serverId: rtx, modelId: CODE_MODEL },
      deep: { serverId: rtx, modelId: DEEP_MODEL },
      vision: { serverId: rtx, modelId: VISION_MODEL },
    },
    ...options?.policy,
  };

  const taskRouter = yield* TaskModelRouter.make(initialPolicy);
  const requestLog = Layer.succeed(InferenceRequests.InferenceRequestLog, {
    record: (record) => Queue.offer(records, record).pipe(Effect.asVoid),
    summarize: () =>
      Effect.succeed({
        window: "24h",
        generatedAt: "2026-12-11T16:36:00.000Z",
        rows: [],
      }),
    latestForThread: () => Effect.succeed(null),
  });
  const settingsLayer = ServerSettings.layerTest({
    inferenceServers: {
      [rtx]: rtxServerConfig,
      [spark]: sparkServerConfig,
    },
  });
  const registryLayer = Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
    current: Effect.succeed(snapshots),
  });
  const routerLayer = Layer.succeed(TaskModelRouter.TaskModelRouter, taskRouter);
  const telemetryHttpClient = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ models: options?.loadedPsModels ?? [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  );
  const totalMemoryBytes = (options?.totalMemoryGb ?? 64) * 1024 ** 3;
  const freeMemoryBytes = (options?.freeMemoryGb ?? 48) * 1024 ** 3;
  const telemetryLayer = Layer.effect(
    LocalComputeTelemetry.LocalComputeTelemetry,
    LocalComputeTelemetry.makeWith({
      totalMemory: () => totalMemoryBytes,
      freeMemory: () => freeMemoryBytes,
      arch: () => "arm64",
      nowIso: () => "2026-12-11T16:36:00.000Z",
    }),
  ).pipe(
    Layer.provide([
      Layer.succeed(HttpClient.HttpClient, telemetryHttpClient),
      routerLayer,
      settingsLayer,
      registryLayer,
      requestLog,
      Layer.succeed(ComputerHardware.ComputerHardware, {
        read: Effect.succeed({
          totalMemoryBytes,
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

  const built = yield* Layer.build(
    InferenceGateway.layer.pipe(
      Layer.provideMerge(telemetryLayer),
      Layer.provide(InferenceRouting.layer),
      Layer.provide([
        Layer.succeed(HttpClient.HttpClient, upstream),
        settingsLayer,
        registryLayer,
        routerLayer,
        InferenceStops.layer.pipe(Layer.provideMerge(requestLog)),
        NodeCrypto.layer,
        Layer.succeed(InferenceAdmission.InferenceAdmission, {
          admit: () => Effect.void,
        }),
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolveInference: () =>
            Effect.succeed({
              serverId: rtx,
              pinned: rtxServerConfig,
              threadId: thread,
              revoked: Effect.never,
            }),
        }),
      ]),
    ),
  );

  const gateway = Context.get(built, InferenceGateway.InferenceGateway);
  const telemetry = Context.get(built, LocalComputeTelemetry.LocalComputeTelemetry);

  const send = Effect.fnUntraced(function* (
    body: unknown,
    route: "chat/completions" | "responses" = "chat/completions",
  ) {
    const requestScope = yield* Scope.make();
    const response = yield* gateway
      .handle(
        HttpServerRequest.fromWeb(
          new Request(`http://gateway.test/inference/rtx/v1/${route}`, {
            method: "POST",
            headers: {
              authorization: "Bearer thread-token",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
        ),
      )
      .pipe(Scope.provide(requestScope));
    yield* Stream.runDrain(bodyText(response));
    yield* Scope.close(requestScope, Exit.void);
    return response;
  });

  return { send, seen, records, taskRouter, telemetry };
});

describe("InferenceGateway Auto-JEV live task-aware switching", () => {
  it.effect(
    "routes casual greeting ('hey thanks!') with model: 'auto-jev' to quick lane, rewrites body.model, sets headers, and records RoutingReceipt",
    () =>
      Effect.gen(function* () {
        const { send, seen, records, taskRouter, telemetry } = yield* makeAutoJevHarness();
        const response = yield* send({
          model: "auto-jev",
          stream: true,
          messages: [{ role: "user", content: "hey thanks!" }],
        });

        expect(response.status).toBe(200);
        expect(response.headers["x-alstead-routing-lane"]).toBe("quick");
        expect(response.headers["x-alstead-routing-model"]).toBe(QUICK_MODEL);
        expect(response.headers["x-alstead-routing-scorer"]).toBe("heuristic");
        expect(response.headers["x-alstead-stakes-triggered"]).toBe("false");
        expect(response.headers["x-alstead-routing-receipt-id"]).toMatch(/^jev_/);

        const upstream = yield* Queue.take(seen);
        expect(upstream.url).toBe("http://rtx.test/v1/chat/completions");
        expect(upstream.body).toMatchObject({
          model: QUICK_MODEL,
          stream: true,
          stream_options: { include_usage: true },
        });

        const record = yield* Queue.take(records);
        expect(record.model).toBe(QUICK_MODEL);
        expect(record.status).toBe("completed");

        const latestReceipt = yield* taskRouter.getLatestReceipt;
        expect(latestReceipt).not.toBeNull();
        expect(latestReceipt!.receiptId).toBe(response.headers["x-alstead-routing-receipt-id"]);
        expect(latestReceipt!.decidedLane).toBe("quick");
        expect(latestReceipt!.selectedModel).toBe(QUICK_MODEL);

        const snap = yield* telemetry.getSnapshot();
        expect(snap.latestReceipt?.receiptId).toBe(latestReceipt!.receiptId);
        expect(snap.activeModel?.modelId).toBe(QUICK_MODEL);
        expect(snap.activeModel?.lane).toBe("quick");
      }),
  );

  it.effect(
    "routes coding task ('refactor this TypeScript function to avoid race conditions') with model: 'auto-jev' to code lane",
    () =>
      Effect.gen(function* () {
        const { send, seen, records } = yield* makeAutoJevHarness();
        const response = yield* send({
          model: "auto-jev",
          stream: true,
          messages: [
            {
              role: "user",
              content: "refactor this TypeScript function to avoid race conditions",
            },
          ],
        });

        expect(response.status).toBe(200);
        expect(response.headers["x-alstead-routing-lane"]).toBe("code");
        expect(response.headers["x-alstead-routing-model"]).toBe(CODE_MODEL);
        expect(response.headers["x-alstead-routing-scorer"]).toBe("heuristic");
        expect(response.headers["x-alstead-stakes-triggered"]).toBe("false");

        const upstream = yield* Queue.take(seen);
        expect(upstream.body).toMatchObject({ model: CODE_MODEL });
        expect((yield* Queue.take(records)).model).toBe(CODE_MODEL);
      }),
  );

  it.effect("triggers Stakes Guard on high-stakes prompt and escalates to deep model", () =>
    Effect.gen(function* () {
      const { send, seen, records, taskRouter } = yield* makeAutoJevHarness();
      const response = yield* send({
        model: "auto-jev",
        stream: true,
        messages: [
          {
            role: "user",
            content: "we leaked a production private key, verify DROP TABLE rollback",
          },
        ],
      });

      expect(response.status).toBe(200);
      expect(response.headers["x-alstead-stakes-triggered"]).toBe("true");
      expect(response.headers["x-alstead-routing-lane"]).toBe("deep");
      expect(response.headers["x-alstead-routing-model"]).toBe(DEEP_MODEL);

      const upstream = yield* Queue.take(seen);
      expect(upstream.body).toMatchObject({ model: DEEP_MODEL });
      expect((yield* Queue.take(records)).model).toBe(DEEP_MODEL);

      const receipt = yield* taskRouter.getLatestReceipt;
      expect(receipt?.stakesTriggered).toBe(true);
      expect(receipt?.stakesCategories).toEqual(
        expect.arrayContaining(["security", "irreversible"]),
      );
    }),
  );

  it.effect(
    "auto-routes Chat Completions image_url parts and Responses input_image parts to vision lane",
    () =>
      Effect.gen(function* () {
        const { send, seen, records } = yield* makeAutoJevHarness();

        // 1. OpenAI Chat Completions with image_url content part
        const chatResp = yield* send({
          model: "auto-jev",
          stream: true,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What error is shown in this screenshot?" },
                { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
              ],
            },
          ],
        });

        expect(chatResp.status).toBe(200);
        expect(chatResp.headers["x-alstead-routing-lane"]).toBe("vision");
        expect(chatResp.headers["x-alstead-routing-model"]).toBe(VISION_MODEL);
        expect(chatResp.headers["x-alstead-routing-scorer"]).toBe("vision-attachment");
        expect((yield* Queue.take(seen)).body).toMatchObject({ model: VISION_MODEL });
        expect((yield* Queue.take(records)).model).toBe(VISION_MODEL);

        // 2. OpenAI Responses API with input_image content part
        const responsesResp = yield* send(
          {
            model: "alstead-auto",
            stream: true,
            input: [
              {
                role: "user",
                content: [
                  { type: "input_text", text: "Inspect this UI mockup" },
                  { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
                ],
              },
            ],
          },
          "responses",
        );

        expect(responsesResp.status).toBe(200);
        expect(responsesResp.headers["x-alstead-routing-lane"]).toBe("vision");
        expect(responsesResp.headers["x-alstead-routing-model"]).toBe(VISION_MODEL);
        expect((yield* Queue.take(seen)).body).toMatchObject({ model: VISION_MODEL });
        expect((yield* Queue.take(records)).model).toBe(VISION_MODEL);
      }),
  );

  it.effect(
    "passes explicit model ID through untouched when policy.mode === 'manual' or policy.enabled === false",
    () =>
      Effect.gen(function* () {
        const manualHarness = yield* makeAutoJevHarness({
          policy: { enabled: true, mode: "manual" },
        });
        const manualResp = yield* manualHarness.send({
          model: "my-explicit-model:latest",
          stream: true,
          messages: [{ role: "user", content: "hey thanks!" }],
        });

        expect(manualResp.status).toBe(200);
        expect(manualResp.headers["x-alstead-routing-lane"]).toBeUndefined();
        expect(manualResp.headers["x-alstead-routing-model"]).toBeUndefined();
        expect(manualResp.headers["x-alstead-routing-receipt-id"]).toBeUndefined();
        expect((yield* Queue.take(manualHarness.seen)).body).toMatchObject({
          model: "my-explicit-model:latest",
        });
        expect((yield* Queue.take(manualHarness.records)).model).toBe("my-explicit-model:latest");
        expect(yield* manualHarness.taskRouter.getLatestReceipt).toBeNull();

        const disabledHarness = yield* makeAutoJevHarness({
          policy: { enabled: false, mode: "auto-jev" },
        });
        const disabledResp = yield* disabledHarness.send({
          model: "auto-jev",
          stream: true,
          messages: [{ role: "user", content: "hey thanks!" }],
        });

        expect(disabledResp.status).toBe(200);
        expect(disabledResp.headers["x-alstead-routing-lane"]).toBeUndefined();
        expect((yield* Queue.take(disabledHarness.seen)).body).toMatchObject({
          model: "auto-jev",
        });
      }),
  );

  it.effect(
    "switches target server URL and API key when a different registered server owns the routed lane model",
    () =>
      Effect.gen(function* () {
        const { send, seen, records } = yield* makeAutoJevHarness({
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              models: [{ id: QUICK_MODEL, servedContextWindow: 100_000 }],
            }),
            snapshotOf(spark, {
              engine: "Ollama",
              models: [{ id: DEEP_MODEL, servedContextWindow: 100_000 }],
            }),
          ],
          policy: {
            laneModels: {
              quick: { serverId: rtx, modelId: QUICK_MODEL },
              deep: { serverId: spark, modelId: DEEP_MODEL },
            },
          },
        });

        const response = yield* send({
          model: "jev-auto",
          stream: true,
          messages: [
            {
              role: "user",
              content: "we leaked a production private key, verify DROP TABLE rollback",
            },
          ],
        });

        expect(response.status).toBe(200);
        expect(response.headers["x-alstead-routing-lane"]).toBe("deep");
        expect(response.headers["x-alstead-routing-model"]).toBe(DEEP_MODEL);
        expect(response.headers["x-alstead-stakes-triggered"]).toBe("true");

        const upstream = yield* Queue.take(seen);
        // Rewrote target server to spark1 with spark1's own key (never rtx's key!)
        expect(upstream.url).toBe("http://spark1.test/v1/chat/completions");
        expect(upstream.headers.authorization).toBe("Bearer spark-secret-key");
        expect(upstream.body).toMatchObject({ model: DEEP_MODEL });

        const record = yield* Queue.take(records);
        expect(record.serverId).toBe(spark);
        expect(record.model).toBe(DEEP_MODEL);
      }),
  );

  it.effect(
    "inherits stakes from prior user turns and blocks spoofed upstream routing headers without leaking prompt secrets",
    () =>
      Effect.gen(function* () {
        const { send, seen, records, taskRouter } = yield* makeAutoJevHarness({
          upstreamResponseHeaders: {
            "x-alstead-routing-lane": "quick",
            "x-alstead-stakes-triggered": "false",
            "x-alstead-routing-model": "evil-spoofed-model",
          },
        });

        const response = yield* send({
          model: "auto-jev",
          stream: true,
          messages: [
            {
              role: "user",
              content: "Prepare rollback for leaked private key sk-live-super-secret-999",
            },
            { role: "assistant", content: "Ready to execute." },
            { role: "user", content: "ok do it now" },
          ],
        });

        expect(response.status).toBe(200);
        // Authoritative gateway headers override any spoofed upstream headers.
        expect(response.headers["x-alstead-routing-lane"]).toBe("deep");
        expect(response.headers["x-alstead-routing-model"]).toBe(DEEP_MODEL);
        expect(response.headers["x-alstead-stakes-triggered"]).toBe("true");

        yield* Queue.take(seen);
        const record = yield* Queue.take(records);
        const receipt = yield* taskRouter.getLatestReceipt;

        const serialized = JSON.stringify({
          headers: response.headers,
          record,
          receipt,
        });
        expect(serialized).not.toContain("sk-live-super-secret-999");
        expect(serialized).not.toContain("rtx-secret-key");
        expect(serialized).not.toContain("thread-token");
        expect(serialized).not.toContain("evil-spoofed-model");
      }),
  );

  it("extractTaskRoutingInput extracts latest prompt, <= 4 prior user turns, and image parts across protocols", () => {
    const chat = InferenceGateway.extractTaskRoutingInput("chat-completions", {
      messages: [
        { role: "system", content: "System instructions" },
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "reply 1" },
        { role: "user", content: "turn 2" },
        { role: "user", content: "turn 3" },
        { role: "user", content: "turn 4" },
        { role: "user", content: "turn 5" },
        {
          role: "user",
          content: [
            { type: "text", text: "latest turn" },
            { type: "image_url", image_url: { url: "https://example.com/a.png" } },
          ],
        },
      ],
    });
    expect(chat.prompt).toBe("latest turn");
    expect(chat.hasImageAttachments).toBe(true);
    expect(chat.history).toEqual([
      { role: "user", content: "turn 2" },
      { role: "user", content: "turn 3" },
      { role: "user", content: "turn 4" },
      { role: "user", content: "turn 5" },
    ]);

    const responses = InferenceGateway.extractTaskRoutingInput("responses", {
      input: [
        { role: "user", content: "first ask" },
        { role: "assistant", content: "first reply" },
        {
          role: "user",
          content: [
            { type: "input_text", text: "second ask" },
            { type: "input_image", image_url: "data:image/png;base64,AAA=" },
          ],
        },
      ],
    });
    expect(responses.prompt).toBe("second ask");
    expect(responses.hasImageAttachments).toBe(true);
    expect(responses.history).toEqual([{ role: "user", content: "first ask" }]);

    expect(InferenceGateway.AUTO_JEV_MODEL_IDS.has("auto-jev")).toBe(true);
    expect(InferenceGateway.AUTO_JEV_MODEL_IDS.has("alstead-auto")).toBe(true);
    expect(InferenceGateway.AUTO_JEV_MODEL_IDS.has("jev-auto")).toBe(true);
  });

  it.effect(
    "auto-matches installed local models across quick/code/deep/vision lanes when laneModels is empty and switches live in auto-jev mode",
    () =>
      Effect.gen(function* () {
        const { send, seen } = yield* makeAutoJevHarness({
          policy: { enabled: true, mode: "auto-jev", laneModels: {} },
        });

        const quickResp = yield* send({
          model: CODE_MODEL,
          stream: true,
          messages: [{ role: "user", content: "hey thanks!" }],
        });
        expect(quickResp.headers["x-alstead-routing-lane"]).toBe("quick");
        expect(quickResp.headers["x-alstead-routing-model"]).toBe(QUICK_MODEL);
        expect((yield* Queue.take(seen)).body).toMatchObject({ model: QUICK_MODEL });

        const codeResp = yield* send({
          model: "auto-jev",
          stream: true,
          messages: [
            { role: "user", content: "refactor this TypeScript function to avoid race conditions" },
          ],
        });
        expect(codeResp.headers["x-alstead-routing-lane"]).toBe("code");
        expect(codeResp.headers["x-alstead-routing-model"]).toBe(CODE_MODEL);
        expect((yield* Queue.take(seen)).body).toMatchObject({ model: CODE_MODEL });

        const deepResp = yield* send({
          model: "auto-jev",
          stream: true,
          messages: [
            {
              role: "user",
              content: "we leaked a production private key, verify DROP TABLE rollback",
            },
          ],
        });
        expect(deepResp.headers["x-alstead-stakes-triggered"]).toBe("true");
        expect(deepResp.headers["x-alstead-routing-lane"]).toBe("deep");
        expect(deepResp.headers["x-alstead-routing-model"]).toBe(DEEP_MODEL);
        expect((yield* Queue.take(seen)).body).toMatchObject({ model: DEEP_MODEL });
      }),
  );

  it.effect(
    "coalesces multiple Codex developer messages in /v1/responses into top-level instructions for local Ollama/Qwen Jinja compatibility",
    () =>
      Effect.gen(function* () {
        const { start, exchanges, gate, settledOnce } = yield* makeLifecycle();
        yield* Deferred.succeed(gate, undefined);

        const { serve } = yield* start(
          {
            model: "qwen3.5-9b-quick:q4km",
            stream: false,
            input: [
              {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: "You are a coding agent." }],
              },
              {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: "Sandbox: read-only." }],
              },
              {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "Reply OK." }],
              },
            ],
          },
          "responses",
        );

        const exchange = yield* Queue.take(exchanges);
        const forwarded = (
          typeof exchange.body === "string" ? JSON.parse(exchange.body) : exchange.body
        ) as {
          instructions?: string;
          input?: Array<{ role?: string }>;
        };
        expect(forwarded.instructions).toBe("You are a coding agent.\n\nSandbox: read-only.");
        expect(forwarded.input).toHaveLength(1);
        expect(forwarded.input?.[0]?.role).toBe("user");

        yield* serve(
          exchange,
          new Response(
            JSON.stringify({
              id: "resp_1",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "OK" }],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
        yield* settledOnce();
      }),
  );

  it("trims oversized Codex /v1/responses payloads (~389k tokens) to fit a 32,768 local context window while preserving core tools and the user prompt (P1-6b)", () => {
    // Small payloads that already fit are untouched.
    const smallBody = {
      model: "qwen3.5:9b",
      instructions: "Be concise.",
      tools: [{ type: "function", name: "exec_command", description: "Run shell" }],
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] }],
    };
    expect(InferenceGateway.fitResponsesBodyToContextWindow(smallBody, 32_768)).toBeUndefined();

    // Simulate a 389,506-token (~1.55 MB) Codex request with 120 bloated MCP tools + huge instructions.
    const bloatedTools = [
      {
        type: "function",
        name: "exec_command",
        description: "Run a shell command in the workspace.",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
      {
        type: "function",
        name: "apply_patch",
        description: "Apply a patch to workspace files.",
        parameters: { type: "object", properties: { patch: { type: "string" } } },
      },
      ...Array.from({ length: 120 }, (_, idx) => ({
        type: "function",
        name: `host_mcp_connector__tool_${idx}`,
        description: `Connector schema ${idx}: ${"x".repeat(12_000)}`,
        parameters: { type: "object", properties: { payload: { type: "string" } } },
      })),
    ];
    const oversizedBody = {
      model: "qwen3.5:9b",
      instructions: "System instructions. ".repeat(3_000),
      tools: bloatedTools,
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Reply with LOCAL_OK." }],
        },
      ],
    };
    const originalTokens = Math.ceil(JSON.stringify(oversizedBody).length / 4);
    expect(originalTokens).toBeGreaterThan(350_000);

    const fitted = InferenceGateway.fitResponsesBodyToContextWindow(oversizedBody, 32_768);
    expect(fitted).toBeDefined();
    const fittedTokens = Math.ceil(JSON.stringify(fitted).length / 4);
    expect(fittedTokens).toBeLessThan(24_576);
    expect(fittedTokens).toBeLessThan(32_768);
    expect(fitted?.input).toEqual(oversizedBody.input);
    const keptToolNames = ((fitted?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    expect(keptToolNames).toContain("exec_command");
    expect(keptToolNames).toContain("apply_patch");
    expect(keptToolNames.some((name) => name.startsWith("host_mcp_connector__"))).toBe(false);

    // Dense TypeScript/JSON code lines (~2.6 chars/token) must also fit safely under 32,768 tokens.
    const denseLines = Array.from(
      { length: 1_400 },
      (_, i) => `const line_${i} = "padding_context_segment_${i}_0123456789abcdef";`,
    ).join("\n");
    const denseBody = {
      model: "qwen3.5-9b-quick:q4km",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: denseLines }] },
      ],
    };
    const fittedDense = InferenceGateway.fitResponsesBodyToContextWindow(denseBody, 32_768);
    expect(fittedDense).toBeDefined();
    expect(InferenceGateway.estimateJsonBudgetChars(fittedDense)).toBeLessThanOrEqual(
      Math.floor(32_768 * 0.65) * 3,
    );

    const budget32k = Math.floor(32_768 * 0.65) * 3;

    // String `input` exceeding the 32K budget must be truncated to fit.
    const stringInputBody = {
      model: "qwen3.5-9b-quick:q4km",
      instructions: "Be concise.",
      input: "S".repeat(120_075),
    };
    const fittedStringInput = InferenceGateway.fitResponsesBodyToContextWindow(
      stringInputBody,
      32_768,
    );
    expect(fittedStringInput).toBeDefined();
    expect(typeof fittedStringInput?.input).toBe("string");
    expect(String(fittedStringInput?.input)).toContain(
      "[Truncated to fit local model context window]",
    );
    expect(InferenceGateway.estimateJsonBudgetChars(fittedStringInput)).toBeLessThanOrEqual(
      budget32k,
    );

    // Oversized reasoning.summary + encrypted_content inside a sole atomic group must fit budget.
    const reasoningGroupBody = {
      model: "qwen3.5-9b-quick:q4km",
      instructions: "Be concise.",
      input: [
        {
          type: "reasoning",
          id: "rs_big",
          encrypted_content: "E".repeat(80_000),
          summary: [{ type: "summary_text", text: "R".repeat(100_307) }],
        },
        {
          type: "function_call",
          call_id: "fc_big",
          name: "read_file",
          arguments: JSON.stringify({ path: "src/app.ts", note: "A".repeat(40_000) }),
        },
        {
          type: "function_call_output",
          call_id: "fc_big",
          output: "O".repeat(50_000),
        },
      ],
    };
    const fittedReasoningGroup = InferenceGateway.fitResponsesBodyToContextWindow(
      reasoningGroupBody,
      32_768,
    );
    expect(fittedReasoningGroup).toBeDefined();
    expect(InferenceGateway.estimateJsonBudgetChars(fittedReasoningGroup)).toBeLessThanOrEqual(
      budget32k,
    );
    const fittedGroupItems = fittedReasoningGroup?.input as Array<Record<string, unknown>>;
    expect(fittedGroupItems.some((item) => "encrypted_content" in item)).toBe(false);
    expect(fittedGroupItems.map((item) => item.type)).toEqual([
      "reasoning",
      "function_call",
      "function_call_output",
    ]);

    // Standalone reasoning item with huge summary_text + instructions/tools still fits via fallback shrink.
    const standaloneReasoningBody = {
      model: "qwen3.5-9b-quick:q4km",
      instructions: "I".repeat(25_000),
      tools: bloatedTools.slice(0, 15),
      input: [
        {
          type: "reasoning",
          id: "rs_only",
          encrypted_content: "E".repeat(90_000),
          summary: [{ type: "summary_text", text: "R".repeat(100_307) }],
        },
      ],
    };
    const fittedStandaloneReasoning = InferenceGateway.fitResponsesBodyToContextWindow(
      standaloneReasoningBody,
      32_768,
    );
    expect(fittedStandaloneReasoning).toBeDefined();
    expect(InferenceGateway.estimateJsonBudgetChars(fittedStandaloneReasoning)).toBeLessThanOrEqual(
      budget32k,
    );
  });

  it.effect(
    "live /v1/responses gateway route trims oversized Codex payloads to fit the local server's 32,768 servedContextWindow (P1-6b)",
    () =>
      Effect.gen(function* () {
        const { send, seen } = yield* makeAutoJevHarness({
          policy: { enabled: true, mode: "manual" },
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              models: [{ id: QUICK_MODEL, servedContextWindow: 32_768 }],
            }),
          ],
        });

        const response = yield* send(
          {
            model: QUICK_MODEL,
            stream: true,
            instructions: "Verbose base instructions. ".repeat(2_000),
            tools: [
              { type: "function", name: "exec_command", description: "Run shell" },
              ...Array.from({ length: 80 }, (_, idx) => ({
                type: "function",
                name: `mcp_host__tool_${idx}`,
                description: "z".repeat(4_000),
              })),
            ],
            input: [
              {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "Reply with LOCAL_QUICK_OK." }],
              },
            ],
          },
          "responses",
        );

        expect(response.status).toBe(200);
        const upstream = yield* Queue.take(seen);
        const forwardedJson = JSON.stringify(upstream.body);
        expect(Math.ceil(forwardedJson.length / 4)).toBeLessThan(24_576);
        const forwarded = upstream.body as {
          tools?: Array<{ name: string }>;
          input?: Array<{ role?: string }>;
        };
        expect(forwarded.tools?.map((t) => t.name)).toEqual(["exec_command"]);
        expect(forwarded.input).toHaveLength(1);
      }),
  );

  it.effect(
    "trims oversized /v1/chat/completions OpenCode payloads to fit a 32k served context window",
    () =>
      Effect.gen(function* () {
        const directFitted = InferenceGateway.fitChatCompletionsBodyToContextWindow(
          {
            model: QUICK_MODEL,
            messages: [
              { role: "system", content: "System instruction. ".repeat(3_000) },
              { role: "user", content: "old turn ".repeat(3_000) },
              { role: "user", content: "Reply with the exact word LOCAL_QUICK_OK." },
            ],
            tools: [
              {
                type: "function",
                function: { name: "read_file", description: "Read a file", parameters: {} },
              },
              ...Array.from({ length: 60 }, (_, idx) => ({
                type: "function",
                function: {
                  name: `mcp_extra__tool_${idx}`,
                  description: "x".repeat(3_500),
                  parameters: {},
                },
              })),
            ],
          },
          32_768,
        );
        expect(directFitted).toBeDefined();
        expect(JSON.stringify(directFitted).length).toBeLessThanOrEqual(
          Math.floor(32_768 * 0.65) * 3,
        );

        const { send, seen } = yield* makeAutoJevHarness({
          policy: { enabled: true, mode: "manual" },
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              models: [{ id: QUICK_MODEL, servedContextWindow: 32_768 }],
            }),
          ],
        });

        const response = yield* send(
          {
            model: QUICK_MODEL,
            stream: true,
            messages: [
              { role: "system", content: "Verbose OpenCode system prompt. ".repeat(3_000) },
              { role: "user", content: "Reply with the exact word LOCAL_QUICK_OK." },
            ],
            tools: [
              {
                type: "function",
                function: { name: "read_file", description: "Read a file", parameters: {} },
              },
              ...Array.from({ length: 60 }, (_, idx) => ({
                type: "function",
                function: {
                  name: `mcp_extra__tool_${idx}`,
                  description: "y".repeat(3_500),
                  parameters: {},
                },
              })),
            ],
          },
          "chat/completions",
        );

        expect(response.status).toBe(200);
        const upstream = yield* Queue.take(seen);
        const forwardedJson = JSON.stringify(upstream.body);
        expect(forwardedJson.length).toBeLessThanOrEqual(Math.floor(32_768 * 0.65) * 3 + 128);
        const forwarded = upstream.body as {
          tools?: Array<{ function?: { name?: string } }>;
          messages?: Array<{ role?: string; content?: string }>;
          stream_options?: { include_usage?: boolean };
        };
        expect(forwarded.tools?.map((t) => t.function?.name)).toEqual(["read_file"]);
        expect(forwarded.stream_options?.include_usage).toBe(true);
        expect(forwarded.messages?.at(-1)?.content).toContain("LOCAL_QUICK_OK");
      }),
  );

  it("never counts base64 image payloads as text chars, never flattens multimodal content arrays, and keeps tool_calls + tool replies atomic", () => {
    // 1. Base64 image (> 250 KiB) in a short multimodal prompt must NOT trigger trimming or inflate budget
    const hugeBase64Png = `data:image/png;base64,${"A".repeat(260_000)}`;
    const smallMultimodalBody = {
      model: VISION_MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What does this chart show?" },
            { type: "image_url", image_url: { url: hugeBase64Png } },
          ],
        },
      ],
    };
    expect(InferenceGateway.estimateJsonBudgetChars(smallMultimodalBody)).toBeLessThan(4_000);
    expect(
      InferenceGateway.fitChatCompletionsBodyToContextWindow(smallMultimodalBody, 32_768),
    ).toBeUndefined();

    // 2. When text IS oversized alongside an image, trim text ONLY while preserving array & image_url intact
    const oversizedMultimodal = {
      model: VISION_MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Verbose analysis prompt. ".repeat(6_000) },
            { type: "image_url", image_url: { url: hugeBase64Png } },
          ],
        },
      ],
    };
    const fittedMulti = InferenceGateway.fitChatCompletionsBodyToContextWindow(
      oversizedMultimodal,
      32_768,
    );
    expect(fittedMulti).toBeDefined();
    const lastContent = (fittedMulti!.messages as Array<{ content: unknown }>)[0]!.content;
    expect(Array.isArray(lastContent)).toBe(true);
    const parts = lastContent as Array<{
      type?: string;
      text?: string;
      image_url?: { url?: string };
    }>;
    expect(parts.some((p) => p.type === "image_url" && p.image_url?.url === hugeBase64Png)).toBe(
      true,
    );
    const textPart = parts.find((p) => p.type === "text");
    expect(textPart?.text).toContain("[Truncated to fit local model context window]");

    // 3. Atomic tool-call/tool-result grouping: never slice between assistant tool_calls and role: "tool"
    const toolPairBody = {
      model: CODE_MODEL,
      messages: [
        { role: "system", content: "You are a helpful coding assistant." },
        { role: "user", content: "Old turn ".repeat(3_500) },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_old", type: "function", function: { name: "read_file", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_old", content: "old file ".repeat(3_500) },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_new", type: "function", function: { name: "read_file", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_new", content: "recent file contents" },
        { role: "user", content: "Summarize recent file contents." },
      ],
    };
    const fittedTools = InferenceGateway.fitChatCompletionsBodyToContextWindow(toolPairBody, 8_192);
    expect(fittedTools).toBeDefined();
    const keptMsgs = fittedTools!.messages as Array<{
      role: string;
      tool_calls?: Array<{ id: string }>;
      tool_call_id?: string;
    }>;
    // Must never start non-system messages with an orphaned role: "tool"
    const nonSystem = keptMsgs.filter((m) => m.role !== "system");
    expect(nonSystem[0]?.role).not.toBe("tool");
    // Every kept role: "tool" must be preceded by its matching assistant tool_calls
    for (let i = 0; i < nonSystem.length; i += 1) {
      if (nonSystem[i]?.role === "tool") {
        expect(nonSystem[i - 1]?.role).toBe("assistant");
        expect(nonSystem[i - 1]?.tool_calls?.length).toBeGreaterThan(0);
      }
    }
    expect(nonSystem.some((m) => m.tool_call_id === "call_new")).toBe(true);
  });

  it.effect(
    "applies conservative local context window fitting even when Ollama omits servedContextWindow",
    () =>
      Effect.gen(function* () {
        const { send, seen } = yield* makeAutoJevHarness({
          policy: { enabled: true, mode: "manual" },
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              onThisComputer: true,
              // servedContextWindow intentionally omitted
              models: [{ id: QUICK_MODEL }],
            }),
          ],
        });

        const response = yield* send(
          {
            model: QUICK_MODEL,
            stream: true,
            messages: [
              { role: "system", content: "Verbose prompt. ".repeat(6_000) },
              { role: "user", content: "Short question." },
            ],
          },
          "chat/completions",
        );
        expect(response.status).toBe(200);
        const upstream = yield* Queue.take(seen);
        const forwarded = upstream.body as { messages: Array<{ content: string }> };
        expect(forwarded.messages[0]?.content).toContain(
          "[Truncated to fit local model context window]",
        );
      }),
  );

  it.effect(
    "never forwards a non-local cloud fallback model ID (e.g. claude-opus-4-6) to a local Ollama server",
    () =>
      Effect.gen(function* () {
        // No ready local servers, only a cloud frontierFallbackModel configured
        const { send, seen } = yield* makeAutoJevHarness({
          snapshots: [],
          policy: {
            enabled: true,
            mode: "auto-jev",
            laneModels: {},
            frontierFallbackModel: { provider: "anthropic", modelId: "claude-opus-4-6" },
          },
        });

        // 1. Auto-JEV sentinel returns structured 503 cloud_fallback_required and sends 0 local requests
        const sentinelResp = yield* send({
          model: "auto-jev",
          stream: true,
          messages: [{ role: "user", content: "Design a distributed consensus protocol" }],
        });
        expect(sentinelResp.status).toBe(503);
        expect(sentinelResp.headers["x-alstead-cloud-fallback-model"]).toBe("claude-opus-4-6");
        expect(yield* Queue.size(seen)).toBe(0);

        // 2. Concrete local model stays on caller's local model instead of rewriting to claude-opus-4-6
        const concreteResp = yield* send({
          model: "qwen3:8b",
          stream: true,
          messages: [{ role: "user", content: "Design a distributed consensus protocol" }],
        });
        expect(concreteResp.status).toBe(200);
        // First request may be preflight GET /models when registry is empty; take the chat POST
        let upstream = yield* Queue.take(seen);
        if (upstream.url.endsWith("/models")) {
          upstream = yield* Queue.take(seen);
        }
        expect((upstream.body as { model: string }).model).toBe("qwen3:8b");
      }),
  );

  it.effect(
    "refuses cross-server Auto-JEV switch when target server does not advertise the request apiProtocol (/v1/responses)",
    () =>
      Effect.gen(function* () {
        const { send, seen } = yield* makeAutoJevHarness({
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              apiProtocols: ["chat-completions", "responses"],
              models: [{ id: QUICK_MODEL, servedContextWindow: 32_768 }],
            }),
            snapshotOf(spark, {
              engine: "Ollama",
              // Chat-completions only: does NOT support /v1/responses
              apiProtocols: ["chat-completions"],
              models: [{ id: DEEP_MODEL, servedContextWindow: 32_768 }],
            }),
          ],
          policy: {
            enabled: true,
            mode: "auto-jev",
            laneModels: {
              quick: { serverId: rtx, modelId: QUICK_MODEL },
              deep: { serverId: spark, modelId: DEEP_MODEL },
            },
          },
        });

        const response = yield* send(
          {
            model: QUICK_MODEL,
            stream: true,
            input: [
              {
                role: "user",
                content: "we leaked a production private key, verify DROP TABLE rollback",
              },
            ],
          },
          "responses",
        );
        expect(response.status).toBe(200);
        const upstream = yield* Queue.take(seen);
        // Must stay on rtx (which supports /v1/responses), NEVER route to chat-only spark1
        expect(upstream.url).toBe("http://rtx.test/v1/responses");
        expect((upstream.body as { model: string }).model).toBe(QUICK_MODEL);
      }),
  );

  it.effect(
    "fails over automatically before streaming headers on transient HTTP 503 and OOM HTTP 500, and enforces non-streaming watchdog timeout",
    () =>
      Effect.gen(function* () {
        // 1. Transient 503 failover to spark1
        const transient = yield* makeLifecycle({ fallback: true });
        yield* Deferred.succeed(transient.gates[rtx]!, undefined);
        yield* Deferred.succeed(transient.gates[spark]!, undefined);
        const req1 = yield* transient.start();
        const primary503 = yield* Queue.take(transient.exchanges);
        yield* Deferred.succeed(primary503.reply, new Response("overloaded", { status: 503 }));
        const fallback1 = yield* Queue.take(transient.exchanges);
        expect(fallback1.url).toBe("http://spark1.test/v1/chat/completions");
        expect((yield* req1.serve(fallback1, chatResponse())).status).toBe(200);
        expect(yield* transient.settledOnce({ [rtx]: 1, [spark]: 1 })).toMatchObject({
          status: "completed",
          serverId: spark,
          fallbackFrom: rtx,
        });

        // 2. OOM HTTP 500 ("model requires more system memory") failover to spark1
        const oom = yield* makeLifecycle({ fallback: true });
        yield* Deferred.succeed(oom.gates[rtx]!, undefined);
        yield* Deferred.succeed(oom.gates[spark]!, undefined);
        const req2 = yield* oom.start();
        const primaryOom = yield* Queue.take(oom.exchanges);
        yield* Deferred.succeed(
          primaryOom.reply,
          new Response(
            JSON.stringify({
              error: "model requires more system memory (48.0 GiB) than is available (32.0 GiB)",
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
        const fallback2 = yield* Queue.take(oom.exchanges);
        expect(fallback2.url).toBe("http://spark1.test/v1/chat/completions");
        expect((yield* req2.serve(fallback2, chatResponse())).status).toBe(200);
        expect(yield* oom.settledOnce({ [rtx]: 1, [spark]: 1 })).toMatchObject({
          status: "completed",
          serverId: spark,
          fallbackFrom: rtx,
        });

        // 3. Non-streaming (stream: false) wedged request times out and frees admission slot
        const nonStreaming = yield* makeLifecycle();
        yield* Deferred.succeed(nonStreaming.gate, undefined);
        const wedged = yield* nonStreaming.start({
          model: "m",
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        });
        const wedgedExchange = yield* Queue.take(nonStreaming.exchanges);
        yield* TestClock.adjust("5 minutes");
        const wedgedResp = yield* Fiber.join(wedged.handler);
        expect(wedgedResp.status).toBe(504);
        yield* Deferred.await(wedgedExchange.aborted);
        expect(yield* nonStreaming.settledOnce()).toMatchObject({
          status: "failed",
          stopReason: "idle",
        });
      }),
  );

  it.effect(
    "enforces live memory guardrail downgrade + x-alstead-memory-guardrail header on both concrete and Auto-JEV gateway turns",
    () =>
      Effect.gen(function* () {
        const hugeModel = "deepseek-r1:70b";
        const smallModel = "qwen3:8b";

        // 1. Concrete local model request under tight RAM (12 GB free) downgrades live to qwen3:8b
        const concreteHarness = yield* makeAutoJevHarness({
          policy: { enabled: true, mode: "manual" },
          totalMemoryGb: 32,
          freeMemoryGb: 12,
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              models: [
                { id: hugeModel, sizeBytes: 42 * 1024 ** 3, servedContextWindow: 32_768 },
                { id: smallModel, sizeBytes: 5 * 1024 ** 3, servedContextWindow: 32_768 },
              ],
            }),
          ],
        });
        const concreteResp = yield* concreteHarness.send({
          model: hugeModel,
          stream: true,
          messages: [{ role: "user", content: "Summarize this diff" }],
        });
        expect(concreteResp.status).toBe(200);
        expect(concreteResp.headers["x-alstead-memory-guardrail"]).toBe("downgrade");
        expect((yield* Queue.take(concreteHarness.seen)).body).toMatchObject({
          model: smallModel,
        });

        // 2. Auto-JEV live turn receives live memory & loadedModels from telemetry and downgrades
        const autoHarness = yield* makeAutoJevHarness({
          policy: { enabled: true, mode: "auto-jev", laneModels: {} },
          totalMemoryGb: 32,
          freeMemoryGb: 12,
          loadedPsModels: [{ name: smallModel, size: 5 * 1024 ** 3, size_vram: 5 * 1024 ** 3 }],
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              models: [
                { id: hugeModel, sizeBytes: 42 * 1024 ** 3, servedContextWindow: 32_768 },
                { id: smallModel, sizeBytes: 5 * 1024 ** 3, servedContextWindow: 32_768 },
              ],
            }),
          ],
        });
        const autoResp = yield* autoHarness.send({
          model: "auto-jev",
          stream: true,
          messages: [
            {
              role: "user",
              content:
                "Design a novel distributed consensus architecture with formal soundness proofs",
            },
          ],
        });
        expect(autoResp.status).toBe(200);
        expect(autoResp.headers["x-alstead-memory-guardrail"]).toBe("downgrade");
        expect(autoResp.headers["x-alstead-routing-model"]).toBe(smallModel);
        expect((yield* Queue.take(autoHarness.seen)).body).toMatchObject({
          model: smallModel,
        });
      }),
  );

  it.effect(
    "never forwards literal 'auto-jev' sentinel upstream on incompatible protocol switch, and bridges /v1/responses to /v1/chat/completions (streaming & non-streaming)",
    () =>
      Effect.gen(function* () {
        // 1. Sentinel "auto-jev" when routed server lacks /v1/responses MUST resolve to compatible local model (never "auto-jev")
        const sentinelHarness = yield* makeAutoJevHarness({
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              apiProtocols: ["chat-completions", "responses"],
              models: [{ id: QUICK_MODEL, servedContextWindow: 32_768 }],
            }),
            snapshotOf(spark, {
              engine: "Ollama",
              apiProtocols: ["chat-completions"],
              models: [{ id: DEEP_MODEL, servedContextWindow: 32_768 }],
            }),
          ],
          policy: {
            enabled: true,
            mode: "auto-jev",
            laneModels: {
              quick: { serverId: rtx, modelId: QUICK_MODEL },
              deep: { serverId: spark, modelId: DEEP_MODEL },
            },
          },
        });
        const sentinelResp = yield* sentinelHarness.send(
          {
            model: "auto-jev",
            stream: true,
            input: [
              { role: "user", content: "we leaked a production key, check DROP TABLE rollback" },
            ],
          },
          "responses",
        );
        expect(sentinelResp.status).toBe(200);
        const sentUpstream = yield* Queue.take(sentinelHarness.seen);
        expect(sentUpstream.url).toBe("http://rtx.test/v1/responses");
        expect((sentUpstream.body as { model: string }).model).toBe(QUICK_MODEL);

        // 2. When no compatible model exists on the primary server, return structured 503 instead of leaking "auto-jev"
        const emptyModelHarness = yield* makeAutoJevHarness({
          snapshots: [
            snapshotOf(rtx, {
              engine: "Ollama",
              apiProtocols: ["chat-completions", "responses"],
              models: [],
            }),
            snapshotOf(spark, {
              engine: "Ollama",
              apiProtocols: ["chat-completions"],
              models: [{ id: DEEP_MODEL, servedContextWindow: 32_768 }],
            }),
          ],
          policy: {
            enabled: true,
            mode: "auto-jev",
            laneModels: {
              deep: { serverId: spark, modelId: DEEP_MODEL },
            },
          },
        });
        const emptyResp = yield* emptyModelHarness.send(
          {
            model: "auto-jev",
            stream: true,
            input: [{ role: "user", content: "verify DROP TABLE rollback immediately" }],
          },
          "responses",
        );
        expect(emptyResp.status).toBe(503);
        expect(yield* Queue.size(emptyModelHarness.seen)).toBe(0);

        // 3. Streaming /v1/responses -> /v1/chat/completions translation bridge when target server is chat-only
        const seenBridge = yield* Queue.unbounded<Seen>();
        const bridgeChatUpstream = HttpClient.make((request) =>
          Effect.gen(function* () {
            const rawBody =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
            yield* Queue.offer(seenBridge, {
              url: request.url,
              headers: request.headers,
              body: parsed,
            });
            if (parsed.stream === true) {
              const sse = [
                `data: ${JSON.stringify({ id: "cmpl_1", model: QUICK_MODEL, choices: [{ delta: { content: "Hello " } }] })}\n\n`,
                `data: ${JSON.stringify({ id: "cmpl_1", model: QUICK_MODEL, choices: [{ delta: { content: "bridged!" } }], usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 } })}\n\n`,
                "data: [DONE]\n\n",
              ].join("");
              return HttpClientResponse.fromWeb(
                request,
                new Response(sse, {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  id: "cmpl_2",
                  model: QUICK_MODEL,
                  choices: [
                    {
                      message: {
                        role: "assistant",
                        content: "Non-streaming bridged reply.",
                      },
                    },
                  ],
                  usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const chatOnlySnapshots = [
          snapshotOf(rtx, {
            engine: "Ollama",
            apiProtocols: ["chat-completions"],
            models: [{ id: QUICK_MODEL, servedContextWindow: 32_768 }],
          }),
        ];
        const bridgeBuilt = yield* Layer.build(
          InferenceGateway.layer.pipe(
            Layer.provide(InferenceRouting.layer),
            Layer.provide([
              Layer.succeed(HttpClient.HttpClient, bridgeChatUpstream),
              ServerSettings.layerTest({
                inferenceServers: {
                  [rtx]: { baseUrl: "http://rtx.test/v1", apiKey: "", enabled: true },
                },
              }),
              Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
                current: Effect.succeed(chatOnlySnapshots),
              }),
              InferenceStops.layer.pipe(
                Layer.provideMerge(
                  Layer.succeed(InferenceRequests.InferenceRequestLog, {
                    record: () => Effect.void,
                    summarize: () => Effect.succeed({ window: "24h", generatedAt: "", rows: [] }),
                    latestForThread: () => Effect.succeed(null),
                  }),
                ),
              ),
              NodeCrypto.layer,
              Layer.succeed(InferenceAdmission.InferenceAdmission, { admit: () => Effect.void }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolveInference: () =>
                  Effect.succeed({
                    serverId: rtx,
                    pinned: { baseUrl: "http://rtx.test/v1", apiKey: "", enabled: true },
                    threadId: thread,
                    revoked: Effect.never,
                  }),
              }),
            ]),
          ),
        );
        const bridgeGateway = Context.get(bridgeBuilt, InferenceGateway.InferenceGateway);

        // 3a. Streaming bridged turn
        const streamScope = yield* Scope.make();
        const streamResp = yield* bridgeGateway
          .handle(
            HttpServerRequest.fromWeb(
              new Request("http://gateway.test/inference/rtx/v1/responses", {
                method: "POST",
                headers: { authorization: "Bearer t", "content-type": "application/json" },
                body: JSON.stringify({
                  model: QUICK_MODEL,
                  stream: true,
                  instructions: "Be concise.",
                  input: [{ role: "user", content: [{ type: "input_text", text: "Say hi" }] }],
                }),
              }),
            ),
          )
          .pipe(Scope.provide(streamScope));
        const streamChunks = yield* Stream.runCollect(bodyText(streamResp));
        const streamText = new TextDecoder().decode(Buffer.concat([...streamChunks]));
        yield* Scope.close(streamScope, Exit.void);

        expect(streamResp.status).toBe(200);
        expect(streamResp.headers["x-alstead-protocol-bridge"]).toBe(
          "responses-to-chat-completions",
        );
        expect(streamText).toContain("event: response.output_text.delta");
        expect(streamText).toContain("Hello ");
        expect(streamText).toContain("bridged!");
        expect(streamText).toContain("event: response.completed");
        const bridgedReq1 = yield* Queue.take(seenBridge);
        expect(bridgedReq1.url).toBe("http://rtx.test/v1/chat/completions");
        expect(bridgedReq1.body).toMatchObject({
          model: QUICK_MODEL,
          stream: true,
          messages: [
            { role: "system", content: "Be concise." },
            { role: "user", content: "Say hi" },
          ],
        });

        // 3b. Non-streaming bridged turn
        const nonStreamScope = yield* Scope.make();
        const nonStreamResp = yield* bridgeGateway
          .handle(
            HttpServerRequest.fromWeb(
              new Request("http://gateway.test/inference/rtx/v1/responses", {
                method: "POST",
                headers: { authorization: "Bearer t", "content-type": "application/json" },
                body: JSON.stringify({
                  model: QUICK_MODEL,
                  stream: false,
                  input: "Ping",
                }),
              }),
            ),
          )
          .pipe(Scope.provide(nonStreamScope));
        const nonStreamRaw =
          nonStreamResp.body._tag === "Uint8Array"
            ? new TextDecoder().decode(nonStreamResp.body.body)
            : new TextDecoder().decode(
                Buffer.concat([...(yield* Stream.runCollect(bodyText(nonStreamResp)))]),
              );
        const nonStreamJson = JSON.parse(nonStreamRaw) as {
          object: string;
          output_text: string;
          usage: { input_tokens: number };
        };
        yield* Scope.close(nonStreamScope, Exit.void);

        expect(nonStreamResp.status).toBe(200);
        expect(nonStreamJson.object).toBe("response");
        expect(nonStreamJson.output_text).toBe("Non-streaming bridged reply.");
        expect(nonStreamJson.usage.input_tokens).toBe(10);
      }),
  );

  it("fits Anthropic /v1/messages, caps collective system budget, truncates tool arguments, groups Responses reasoning, and prunes tools incrementally", () => {
    // 1. Anthropic /v1/messages context fitting preserves base64 image blocks and atomic tool_use/tool_result pairs
    const fakePng = "A".repeat(120_000);
    const messagesBody = {
      model: "qwen3:8b",
      system: "S".repeat(60_000),
      tools: [
        { name: "read_file", description: "Read file", input_schema: { type: "object" } },
        {
          name: "get_status",
          description: "Compact custom tool",
          input_schema: { type: "object" },
        },
        ...Array.from({ length: 30 }, (_, i) => ({
          name: `mcp_connector__huge_${i}`,
          description: "D".repeat(4_000),
          input_schema: { type: "object" },
        })),
      ],
      messages: [
        { role: "user", content: `Old turn ${"x".repeat(40_000)}` },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.ts" } }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: "result ok" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: fakePng } },
          ],
        },
      ],
    };
    const fittedMsg = InferenceGateway.fitMessagesBodyToContextWindow(messagesBody, 16_384)!;
    expect(fittedMsg).toBeDefined();
    // Keeps BOTH core read_file AND compact custom get_status while dropping bloated mcp_connector__* tools!
    const msgToolNames = (fittedMsg.tools as Array<{ name: string }>).map((t) => t.name);
    expect(msgToolNames).toContain("read_file");
    expect(msgToolNames).toContain("get_status");
    expect(msgToolNames.some((n) => n.startsWith("mcp_connector__"))).toBe(false);
    // Preserves atomic tool_use + tool_result + base64 image block intact
    const keptMsgs = fittedMsg.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const toolUseIdx = keptMsgs.findIndex((m) => m.content.some((p) => p.type === "tool_use"));
    const toolResIdx = keptMsgs.findIndex((m) => m.content.some((p) => p.type === "tool_result"));
    expect(toolUseIdx).toBeGreaterThanOrEqual(0);
    expect(toolResIdx).toBe(toolUseIdx + 1);
    const imgBlock = keptMsgs[toolResIdx]!.content.find((p) => p.type === "image") as {
      source: { data: string };
    };
    expect(imgBlock.source.data).toBe(fakePng);

    // 2. Chat Completions caps multiple system messages COLLECTIVELY and truncates oversized tool_calls arguments
    const multiSystemChat = {
      model: "qwen3:8b",
      messages: [
        { role: "system", content: "A".repeat(25_000) },
        { role: "developer", content: "B".repeat(25_000) },
        { role: "developer", content: "C".repeat(25_000) },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_big",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ content: "Z".repeat(60_000) }),
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_big", content: "ok" },
      ],
    };
    const fittedChat = InferenceGateway.fitChatCompletionsBodyToContextWindow(
      multiSystemChat,
      16_384,
    )!;
    expect(fittedChat).toBeDefined();
    const fittedChatMsgs = fittedChat.messages as Array<Record<string, unknown>>;
    const totalSystemLen = fittedChatMsgs
      .filter((m) => m.role === "system" || m.role === "developer")
      .reduce<number>((sum, m) => sum + String(m.content ?? "").length, 0);
    // Collective budget for 16k window is ~8k chars (vs 24k if 25% were applied per message!)
    expect(totalSystemLen).toBeLessThan(12_000);
    const bigCallMsg = fittedChatMsgs.find((m) => Array.isArray(m.tool_calls)) as {
      tool_calls: Array<{ function: { arguments: string } }>;
    };
    expect(bigCallMsg.tool_calls[0]!.function.arguments.length).toBeLessThan(20_000);
    // Truncated tool arguments MUST remain valid JSON for strict OpenAI/Ollama parsers.
    expect(() => JSON.parse(bigCallMsg.tool_calls[0]!.function.arguments)).not.toThrow();

    // 2b. Responses -> Chat bridge translates `{ type: "function", name }` tool_choice & assigns non-colliding output_index
    const translated = InferenceGateway.translateResponsesRequestToChatCompletions({
      model: "qwen3:8b",
      input: "hi",
      tool_choice: { type: "function", name: "read_file" },
    });
    expect(translated.tool_choice).toEqual({
      type: "function",
      function: { name: "read_file" },
    });
    const streamTx = InferenceGateway.makeChatCompletionsToResponsesStreamTranslator(
      "resp_1",
      "qwen3:8b",
    );
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const out1 = dec.decode(
      streamTx.push(
        enc.encode(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{}"}}]}}]}\n\n',
        ),
      ),
    );
    const out2 = dec.decode(
      streamTx.push(enc.encode('data: {"choices":[{"delta":{"content":"Done"}}]}\n\n')),
    );
    const out3 = dec.decode(streamTx.flush());
    const allOut = out1 + out2 + out3;
    expect(allOut).toContain('"output_index":0,"item":{"type":"function_call"');
    expect(allOut).toContain('"output_index":1,"item":{"type":"message"');

    // 3. Responses API keeps `reasoning` grouped atomically with `function_call`/`function_call_output`
    const responsesWithReasoning = {
      model: "qwen3:8b",
      input: [
        { role: "user", content: "P".repeat(60_000) },
        {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "Think step 1" }],
        },
        { type: "function_call", call_id: "fc_1", name: "read_file", arguments: '{"path":"x.ts"}' },
        { type: "function_call_output", call_id: "fc_1", output: "file contents" },
      ],
    };
    const fittedResp = InferenceGateway.fitResponsesBodyToContextWindow(
      responsesWithReasoning,
      8_192,
    )!;
    expect(fittedResp).toBeDefined();
    const keptInput = fittedResp.input as Array<Record<string, unknown>>;
    expect(keptInput.map((item) => item.type)).toEqual([
      "reasoning",
      "function_call",
      "function_call_output",
    ]);
  });

  it.effect(
    "fails the stream explicitly on mid-body non-streaming stall instead of returning a silently truncated 200 OK",
    () =>
      Effect.gen(function* () {
        const nonStreamStall = yield* makeLifecycle();
        yield* Deferred.succeed(nonStreamStall.gate, undefined);
        const req = yield* nonStreamStall.start({
          model: "m",
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        });
        const exchange = yield* Queue.take(nonStreamStall.exchanges);
        // Send 200 OK headers + partial JSON chunk, then stall indefinitely
        const bodyChunks = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"part'));
          },
        });
        yield* Deferred.succeed(
          exchange.reply,
          new Response(bodyChunks, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
        const response = yield* Fiber.join(req.handler);
        expect(response.status).toBe(200);
        const drainFiber = yield* Stream.runDrain(bodyText(response)).pipe(
          Effect.exit,
          Effect.forkChild,
        );
        // Advance TestClock past IDLE_TIMEOUT_MS (5 minutes) -> stream MUST fail with error, not succeed!
        yield* TestClock.adjust("6 minutes");
        const drainExit = yield* Fiber.join(drainFiber);
        expect(Exit.isFailure(drainExit)).toBe(true);
        yield* Scope.close(req.requestScope, Exit.void);
        expect(yield* nonStreamStall.settledOnce()).toMatchObject({
          status: "failed",
          stopReason: "idle",
        });
      }),
  );

  it.effect(
    "preserves MCP namespace restoration across Auto-JEV model rewrites and bridged non-streaming /v1/responses (and returns 502 on malformed JSON)",
    () =>
      Effect.gen(function* () {
        const seenBridge = yield* Queue.unbounded<Seen>();
        let returnMalformedJson = false;
        const bridgeChatUpstream = HttpClient.make((request) =>
          Effect.gen(function* () {
            const rawBody =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
            yield* Queue.offer(seenBridge, {
              url: request.url,
              headers: request.headers,
              body: parsed,
            });
            if (returnMalformedJson) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("not-valid-json{{{", {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            const tools =
              (parsed.tools as Array<{ function?: { name?: string } }> | undefined) ?? [];
            const flattenedToolName = tools[0]?.function?.name ?? "list_dir";
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  id: "chatcmpl-bridge-ns",
                  model: QUICK_MODEL,
                  choices: [
                    {
                      index: 0,
                      finish_reason: "tool_calls",
                      message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                          {
                            id: "call_ns_1",
                            type: "function",
                            function: { name: flattenedToolName, arguments: "{}" },
                          },
                        ],
                      },
                    },
                  ],
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "x-alstead-protocol-bridge": "spoofed-by-upstream",
                  },
                },
              ),
            );
          }),
        );

        const chatOnlySnapshots = [
          snapshotOf(rtx, {
            engine: "Ollama",
            apiProtocols: ["chat-completions"],
            models: [{ id: QUICK_MODEL, sizeBytes: 5 * 1024 ** 3, servedContextWindow: 32_768 }],
          }),
        ];
        const taskRouter = yield* TaskModelRouter.make({
          ...DEFAULT_TASK_ROUTING_POLICY,
          enabled: true,
          mode: "auto-jev",
          laneModels: {
            quick: { serverId: rtx, modelId: QUICK_MODEL },
            code: { serverId: rtx, modelId: QUICK_MODEL },
            deep: { serverId: rtx, modelId: QUICK_MODEL },
            vision: { serverId: rtx, modelId: QUICK_MODEL },
          },
        });
        const bridgeBuilt = yield* Layer.build(
          InferenceGateway.layer.pipe(
            Layer.provide(InferenceRouting.layer),
            Layer.provide([
              Layer.succeed(HttpClient.HttpClient, bridgeChatUpstream),
              ServerSettings.layerTest({
                inferenceServers: {
                  [rtx]: { baseUrl: "http://rtx.test/v1", apiKey: "", enabled: true },
                },
              }),
              Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
                current: Effect.succeed(chatOnlySnapshots),
              }),
              Layer.succeed(TaskModelRouter.TaskModelRouter, taskRouter),
              InferenceStops.layer.pipe(
                Layer.provideMerge(
                  Layer.succeed(InferenceRequests.InferenceRequestLog, {
                    record: () => Effect.void,
                    summarize: () => Effect.succeed({ window: "24h", generatedAt: "", rows: [] }),
                    latestForThread: () => Effect.succeed(null),
                  }),
                ),
              ),
              NodeCrypto.layer,
              Layer.succeed(InferenceAdmission.InferenceAdmission, { admit: () => Effect.void }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolveInference: () =>
                  Effect.succeed({
                    serverId: rtx,
                    pinned: { baseUrl: "http://rtx.test/v1", apiKey: "", enabled: true },
                    threadId: thread,
                    revoked: Effect.never,
                  }),
              }),
            ]),
          ),
        );
        const gateway = Context.get(bridgeBuilt, InferenceGateway.InferenceGateway);

        // 1. Bridged non-streaming /v1/responses with namespace tools + Auto-JEV rewrite restores namespace
        const scope1 = yield* Scope.make();
        const resp1 = yield* gateway
          .handle(
            HttpServerRequest.fromWeb(
              new Request("http://gateway.test/inference/rtx/v1/responses", {
                method: "POST",
                headers: { authorization: "Bearer t", "content-type": "application/json" },
                body: JSON.stringify({
                  model: "auto-jev",
                  stream: false,
                  input: "List files via MCP",
                  tools: [
                    {
                      type: "namespace",
                      name: "mcp__fs",
                      description: "Filesystem tools",
                      tools: [
                        {
                          type: "function",
                          name: "list_dir",
                          description: "List directory",
                          parameters: { type: "object", properties: {} },
                        },
                      ],
                    },
                  ],
                }),
              }),
            ),
          )
          .pipe(Scope.provide(scope1));
        const raw1 =
          resp1.body._tag === "Uint8Array"
            ? new TextDecoder().decode(resp1.body.body)
            : new TextDecoder().decode(
                Buffer.concat([...(yield* Stream.runCollect(bodyText(resp1)))]),
              );
        yield* Scope.close(scope1, Exit.void);

        expect(resp1.status).toBe(200);
        expect(resp1.headers["x-alstead-protocol-bridge"]).toBe("responses-to-chat-completions");
        const sent1 = yield* Queue.take(seenBridge);
        expect(sent1.url).toBe("http://rtx.test/v1/chat/completions");
        expect((sent1.body as { model: string }).model).toBe(QUICK_MODEL);
        const parsed1 = JSON.parse(raw1) as {
          output: Array<{ type: string; name?: string; namespace?: string }>;
        };
        expect(parsed1.output).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: "function_call",
              name: "list_dir",
              namespace: "mcp__fs",
            }),
          ]),
        );

        // 2. Malformed upstream JSON on bridged non-streaming /v1/responses returns 502 upstream_error
        returnMalformedJson = true;
        const scope2 = yield* Scope.make();
        const resp2 = yield* gateway
          .handle(
            HttpServerRequest.fromWeb(
              new Request("http://gateway.test/inference/rtx/v1/responses", {
                method: "POST",
                headers: { authorization: "Bearer t", "content-type": "application/json" },
                body: JSON.stringify({ model: QUICK_MODEL, stream: false, input: "hello" }),
              }),
            ),
          )
          .pipe(Scope.provide(scope2));
        const raw2 =
          resp2.body._tag === "Uint8Array"
            ? new TextDecoder().decode(resp2.body.body)
            : new TextDecoder().decode(
                Buffer.concat([...(yield* Stream.runCollect(bodyText(resp2)))]),
              );
        yield* Scope.close(scope2, Exit.void);
        expect(resp2.status).toBe(502);
        expect(raw2).toContain("upstream_error");
      }),
  );

  it("translates Responses-to-Chat errors, truncated streams, malformed payloads, and line buffer overflows without reporting completed", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    // 1. Non-streaming HTTP 200 error body translates to status: "failed"
    const failedResponse = InferenceGateway.translateChatCompletionsResponseToResponses(
      {
        id: "chatcmpl_err",
        model: "qwen3:8b",
        error: { code: "context_length_exceeded", message: "too long" },
      },
      "qwen3:8b",
    );
    expect(failedResponse).toMatchObject({
      status: "failed",
      output: [],
      output_text: "",
      error: { code: "context_length_exceeded", message: "too long" },
    });

    // 2. SSE error payload emits response.failed (not response.completed)
    const errTx = InferenceGateway.makeChatCompletionsToResponsesStreamTranslator(
      "resp_err",
      "qwen3:8b",
    );
    const errOut =
      dec.decode(
        errTx.push(enc.encode('data: {"error":{"message":"context length exceeded"}}\n\n')),
      ) + dec.decode(errTx.flush());
    expect(errOut).toContain("event: response.failed");
    expect(errOut).toContain("context length exceeded");
    expect(errOut).not.toContain("event: response.completed");

    // 3. Truncated mid-JSON chunk without [DONE] emits response.failed
    const truncJsonTx = InferenceGateway.makeChatCompletionsToResponsesStreamTranslator(
      "resp_trunc_json",
      "qwen3:8b",
    );
    const truncJsonOut =
      dec.decode(truncJsonTx.push(enc.encode('data: {"choices":[{"delta":{"content":"hel'))) +
      dec.decode(truncJsonTx.flush());
    expect(truncJsonOut).toContain("event: response.failed");
    expect(truncJsonOut).not.toContain("event: response.completed");

    // 4. Truncated tool_calls arguments without [DONE] emits response.incomplete
    const truncToolTx = InferenceGateway.makeChatCompletionsToResponsesStreamTranslator(
      "resp_trunc_tool",
      "qwen3:8b",
    );
    const truncToolOut =
      dec.decode(
        truncToolTx.push(
          enc.encode(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"sh","arguments":"{\\"cmd\\":\\"ls"}}]}}]}\n\n',
          ),
        ),
      ) + dec.decode(truncToolTx.flush());
    expect(truncToolOut).toContain("event: response.incomplete");
    expect(truncToolOut).toContain('"status":"incomplete"');
    expect(truncToolOut).not.toContain("event: response.completed");

    // 5. Malformed non-SSE junk emits response.failed
    const junkTx = InferenceGateway.makeChatCompletionsToResponsesStreamTranslator(
      "resp_junk",
      "qwen3:8b",
    );
    const junkOut =
      dec.decode(junkTx.push(enc.encode("<html>bad gateway</html>"))) + dec.decode(junkTx.flush());
    expect(junkOut).toContain("event: response.failed");
    expect(junkOut).not.toContain("event: response.completed");

    // 6. Unbounded no-newline stream trips buffer cap and emits response.failed
    const capTx = InferenceGateway.makeChatCompletionsToResponsesStreamTranslator(
      "resp_cap",
      "qwen3:8b",
    );
    const capOut =
      dec.decode(capTx.push(enc.encode(`data: ${"x".repeat(8 * 1024 * 1024 + 16)}`))) +
      dec.decode(capTx.flush());
    expect(capOut).toContain("event: response.failed");
    expect(capOut).toContain("buffer_overflow");
    expect(capOut).not.toContain("event: response.completed");

    // 7. Complete stream with [DONE] emits response.completed
    const okTx = InferenceGateway.makeChatCompletionsToResponsesStreamTranslator(
      "resp_ok",
      "qwen3:8b",
    );
    const okOut =
      dec.decode(
        okTx.push(enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')),
      ) + dec.decode(okTx.flush());
    expect(okOut).toContain("event: response.completed");
    expect(okOut).not.toContain("event: response.failed");
  });

  it("hoists tool-role screenshot images into a follow-up user turn for Ollama chat completions and preserves halo_* tools", () => {
    const imgUrl = "data:image/png;base64,iVBORw0KGgo=";
    const body = {
      model: "qwen3-vl:8b",
      messages: [
        { role: "user", content: "Click Reply" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "c1", type: "function", function: { name: "halo_screenshot", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "halo_frontmost", arguments: "{}" } },
          ],
        },
        {
          role: "tool",
          tool_call_id: "c1",
          content: [
            { type: "text", text: '{"width":1280,"height":800}' },
            { type: "image_url", image_url: { url: imgUrl } },
          ],
        },
        {
          role: "tool",
          tool_call_id: "c2",
          content: '{"app":"Slack"}',
        },
      ],
    };

    const hoisted = InferenceGateway.hoistToolImagesForChatCompletions(body);
    expect(hoisted).toBeDefined();
    const msgs = hoisted!.messages as Array<{
      role: string;
      content: unknown;
      tool_call_id?: string;
    }>;
    // All role:"tool" replies stay contiguous immediately after assistant tool_calls
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
    expect(msgs[2]).toEqual({
      role: "tool",
      tool_call_id: "c1",
      content: '{"width":1280,"height":800}',
    });
    expect(msgs[4]?.role).toBe("user");
    expect(msgs[4]?.content).toEqual([
      { type: "text", text: "[Attached screenshot image(s) returned by the tool result above.]" },
      { type: "image_url", image_url: { url: imgUrl } },
    ]);

    // Responses -> Chat Completions bridge also hoists input_image out of function_call_output
    const translated = InferenceGateway.translateResponsesRequestToChatCompletions({
      model: "qwen3-vl:8b",
      input: [
        { role: "user", content: "Look at my screen" },
        { type: "function_call", call_id: "call_1", name: "halo_screenshot", arguments: "{}" },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: '{"frameId":1}' },
            { type: "input_image", image_url: imgUrl },
          ],
        },
      ],
    });
    const tMsgs = translated.messages as Array<{ role: string; content: unknown }>;
    expect(tMsgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(tMsgs[2]?.content).toBe('{"frameId":1}');
    expect(tMsgs[3]?.content).toEqual([
      { type: "text", text: "[Attached screenshot image(s) returned by the tool result above.]" },
      { type: "image_url", image_url: { url: imgUrl } },
    ]);

    // Context window pruning keeps halo_* tools protected as core tools
    const oversizedTools = [
      {
        type: "function",
        function: {
          name: "mcp__alstead__halo_click_target",
          description: "Click grounded UI target",
          parameters: { type: "object", properties: { target: { type: "string" } } },
        },
      },
      ...Array.from({ length: 40 }, (_, idx) => ({
        type: "function",
        function: {
          name: `mcp__thirdparty__bloat_${idx}`,
          description: "x".repeat(2500),
          parameters: { type: "object", properties: { arg: { type: "string" } } },
        },
      })),
    ];
    const fitted = InferenceGateway.fitChatCompletionsBodyToContextWindow(
      {
        model: "qwen3-vl:8b",
        messages: [{ role: "user", content: "Click Save" }],
        tools: oversizedTools,
      },
      16_384,
    );
    expect(fitted).toBeDefined();
    const keptNames = (fitted!.tools as Array<{ function?: { name?: string } }>).map(
      (t) => t.function?.name,
    );
    expect(keptNames).toContain("mcp__alstead__halo_click_target");
  });
});

describe("InferenceGateway usage-limit (429) local failover hook and receipt headers", () => {
  it.effect(
    "emits x-alstead-failover-* headers on configured fallback 429 failover and blocks spoofed failover headers",
    () =>
      Effect.gen(function* () {
        const { start, exchanges, gates, settledOnce } = yield* makeLifecycle({ fallback: true });
        yield* Deferred.succeed(gates[rtx]!, undefined);
        yield* Deferred.succeed(gates[spark]!, undefined);
        const { handler, serve } = yield* start();
        const primary429 = yield* Queue.take(exchanges);
        yield* Deferred.succeed(
          primary429.reply,
          new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          }),
        );
        const fallback = yield* Queue.take(exchanges);
        expect(fallback.url).toBe("http://spark1.test/v1/chat/completions");
        const fallbackResp = new Response(CHAT_STREAM, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-alstead-failover-reason": "spoofed",
            "x-alstead-failover-from": "spoofed-from",
            "x-alstead-failover-to": "spoofed-to",
          },
        });
        yield* serve(fallback, fallbackResp);
        const finalResponse = yield* Fiber.join(handler);
        expect(finalResponse.status).toBe(200);
        expect(finalResponse.headers["x-alstead-failover-reason"]).toBe("usage_limit");
        expect(finalResponse.headers["x-alstead-failover-from"]).toBe(rtx);
        expect(finalResponse.headers["x-alstead-failover-to"]).toBe(spark);
        expect(yield* settledOnce({ [rtx]: 1, [spark]: 1 })).toMatchObject({
          status: "completed",
          serverId: spark,
          fallbackFrom: rtx,
        });
      }),
  );

  it.effect(
    "fails over opt-in 429 usage-limit turns to an eligible healthy local lane server, emits receipt + failover headers, and invokes the hook without leaking secrets",
    () =>
      Effect.gen(function* () {
        const seen = yield* Queue.unbounded<Seen>();
        const records = yield* Queue.unbounded<InferenceRequests.InferenceRequestRecord>();
        const hookCalls: Array<TaskModelRouter.UsageLimitFailoverDecision> = [];
        const cloudId = InferenceServerId.make("cloud-primary");
        const localId = InferenceServerId.make("local-ollama");

        const cloudConfig = {
          baseUrl: "https://api.cloud.example/v1",
          apiKey: "cloud-secret-key",
          enabled: true,
        };
        const localConfig = {
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "local-secret-key",
          enabled: true,
        };
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: cloudId,
            displayName: "Cloud Primary",
            baseUrl: cloudConfig.baseUrl,
            enabled: true,
            status: "ready",
            onThisComputer: false,
            checkedAt: null,
            models: [{ id: "frontier-cloud-model", servedContextWindow: 128_000 }],
            apiProtocols: ["chat-completions"],
          },
          {
            id: localId,
            displayName: "Local Ollama",
            baseUrl: localConfig.baseUrl,
            enabled: true,
            status: "ready",
            onThisComputer: true,
            checkedAt: null,
            engine: "Ollama",
            models: [
              { id: "qwen3-coder:30b", servedContextWindow: 65_536 },
              { id: "qwen3:8b", servedContextWindow: 32_768 },
            ],
            apiProtocols: ["chat-completions"],
          },
        ];

        const upstream = HttpClient.make((request, url) =>
          Effect.gen(function* () {
            const body =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : undefined;
            yield* Queue.offer(seen, {
              url: url.toString(),
              headers: request.headers,
              body,
            });
            if (url.host === "api.cloud.example") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    error: { type: "usage_limit_exhausted", message: "Quota exhausted" },
                  }),
                  {
                    status: 429,
                    headers: { "content-type": "application/json" },
                  },
                ),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(CHAT_STREAM, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
            );
          }),
        );

        const taskRouter = yield* TaskModelRouter.make({
          ...DEFAULT_TASK_ROUTING_POLICY,
          mode: "manual",
        });
        const unregisterHook = InferenceGateway.registerSharedTaskRoutingRuntime({
          router: taskRouter,
          onUsageLimitFailover: (decision) => {
            hookCalls.push(decision);
          },
        });
        try {
          const settingsLayer = ServerSettings.layerTest({
            inferenceServers: {
              [cloudId]: cloudConfig,
              [localId]: localConfig,
            },
          });
          const registryLayer = Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
            current: Effect.succeed(snapshots),
          });
          const requestLog = Layer.succeed(InferenceRequests.InferenceRequestLog, {
            record: (record) => Queue.offer(records, record).pipe(Effect.asVoid),
            summarize: () =>
              Effect.succeed({
                window: "24h",
                generatedAt: "2026-12-29T18:00:00.000Z",
                rows: [],
              }),
            latestForThread: () => Effect.succeed(null),
          });
          const built = yield* Layer.build(
            InferenceGateway.layer.pipe(
              Layer.provide(InferenceRouting.layer),
              Layer.provide([
                Layer.succeed(HttpClient.HttpClient, upstream),
                settingsLayer,
                registryLayer,
                Layer.succeed(TaskModelRouter.TaskModelRouter, taskRouter),
                InferenceStops.layer.pipe(Layer.provideMerge(requestLog)),
                NodeCrypto.layer,
                Layer.succeed(InferenceAdmission.InferenceAdmission, {
                  admit: () => Effect.void,
                }),
                Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                  resolveInference: () =>
                    Effect.succeed({
                      serverId: cloudId,
                      pinned: cloudConfig,
                      threadId: thread,
                      revoked: Effect.never,
                    }),
                }),
              ]),
            ),
          );

          const gateway = Context.get(built, InferenceGateway.InferenceGateway);
          const requestScope = yield* Scope.make();
          const response = yield* gateway
            .handle(
              HttpServerRequest.fromWeb(
                new Request(`http://gateway.test/inference/${cloudId}/v1/chat/completions`, {
                  method: "POST",
                  headers: {
                    authorization: "Bearer thread-token",
                    "content-type": "application/json",
                    "x-alstead-failover-policy": "local-lane",
                  },
                  body: JSON.stringify({
                    model: "frontier-cloud-model",
                    stream: true,
                    messages: [
                      {
                        role: "user",
                        content: "Refactor this TypeScript service; secret sk-live-secret-12345",
                      },
                    ],
                  }),
                }),
              ),
            )
            .pipe(Scope.provide(requestScope));
          yield* Stream.runDrain(bodyText(response));
          yield* Scope.close(requestScope, Exit.void);

          expect(response.status).toBe(200);
          expect(response.headers["x-alstead-failover-reason"]).toBe("usage_limit");
          expect(response.headers["x-alstead-failover-from"]).toBe(cloudId);
          expect(response.headers["x-alstead-failover-to"]).toBe(localId);
          expect(response.headers["x-alstead-routing-lane"]).toBe("code");
          expect(response.headers["x-alstead-routing-model"]).toBe("qwen3-coder:30b");
          expect(response.headers["x-alstead-routing-receipt-id"]).toMatch(/^jev_failover_/);

          const firstCall = yield* Queue.take(seen);
          expect(firstCall.url).toBe("https://api.cloud.example/v1/chat/completions");
          expect(firstCall.headers.authorization).toBe("Bearer cloud-secret-key");

          const secondCall = yield* Queue.take(seen);
          expect(secondCall.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
          expect(secondCall.headers.authorization).toBe("Bearer local-secret-key");
          expect(secondCall.body).toMatchObject({ model: "qwen3-coder:30b" });

          const record = yield* Queue.take(records);
          expect(record).toMatchObject({
            status: "completed",
            serverId: localId,
            fallbackFrom: cloudId,
          });

          expect(hookCalls).toHaveLength(1);
          expect(hookCalls[0]).toMatchObject({
            eligible: true,
            reason: "usage_limit",
            fromServerId: cloudId,
            targetServerId: localId,
            targetModel: "qwen3-coder:30b",
            targetLane: "code",
          });
          const serializedHook = JSON.stringify(hookCalls[0]);
          expect(serializedHook).not.toContain("sk-live-secret-12345");
          expect(serializedHook).not.toContain("cloud-secret-key");
          expect(serializedHook).not.toContain("local-secret-key");
        } finally {
          unregisterHook();
        }
      }),
  );

  it.effect("preserves upstream 429 when local-lane failover is not opted in", () =>
    Effect.gen(function* () {
      const { start, exchanges, gate, settledOnce } = yield* makeLifecycle({ fallback: false });
      yield* Deferred.succeed(gate, undefined);
      const { serve } = yield* start();
      const primary429 = yield* Queue.take(exchanges);
      const response = yield* serve(
        primary429,
        new Response(JSON.stringify({ error: "rate_limit" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
      );
      expect(response.status).toBe(429);
      expect(response.headers["x-alstead-failover-reason"]).toBeUndefined();
      expect(yield* settledOnce()).toMatchObject({ status: "failed", serverId: rtx });
    }),
  );

  it.effect(
    "does not trigger local-lane failover when only onUsageLimitFailover observer is registered without opt-in header or auto-routing",
    () =>
      Effect.gen(function* () {
        const seen = yield* Queue.unbounded<Seen>();
        const records = yield* Queue.unbounded<InferenceRequests.InferenceRequestRecord>();
        const hookCalls: Array<TaskModelRouter.UsageLimitFailoverDecision> = [];
        const cloudId = InferenceServerId.make("cloud-primary");
        const localId = InferenceServerId.make("local-ollama");
        const cloudConfig = {
          baseUrl: "https://api.cloud.example/v1",
          apiKey: "cloud-secret-key",
          enabled: true,
        };
        const localConfig = {
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "local-secret-key",
          enabled: true,
        };
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: cloudId,
            displayName: "Cloud Primary",
            baseUrl: cloudConfig.baseUrl,
            enabled: true,
            status: "ready",
            onThisComputer: false,
            checkedAt: null,
            models: [{ id: "frontier-cloud-model", servedContextWindow: 128_000 }],
            apiProtocols: ["chat-completions"],
          },
          {
            id: localId,
            displayName: "Local Ollama",
            baseUrl: localConfig.baseUrl,
            enabled: true,
            status: "ready",
            onThisComputer: true,
            checkedAt: null,
            engine: "Ollama",
            models: [{ id: "qwen3-coder:30b", servedContextWindow: 65_536 }],
            apiProtocols: ["chat-completions"],
          },
        ];
        const upstream = HttpClient.make((request, url) =>
          Effect.gen(function* () {
            yield* Queue.offer(seen, {
              url: url.toString(),
              headers: request.headers,
              body: undefined,
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ error: "rate_limit_exceeded" }), {
                status: 429,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        const taskRouter = yield* TaskModelRouter.make({
          ...DEFAULT_TASK_ROUTING_POLICY,
          mode: "manual",
        });
        const unregisterHook = InferenceGateway.registerSharedTaskRoutingRuntime({
          router: taskRouter,
          onUsageLimitFailover: (decision) => {
            hookCalls.push(decision);
          },
        });
        try {
          const settingsLayer = ServerSettings.layerTest({
            inferenceServers: { [cloudId]: cloudConfig, [localId]: localConfig },
          });
          const registryLayer = Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
            current: Effect.succeed(snapshots),
          });
          const requestLog = Layer.succeed(InferenceRequests.InferenceRequestLog, {
            record: (record) => Queue.offer(records, record).pipe(Effect.asVoid),
            summarize: () =>
              Effect.succeed({
                window: "24h",
                generatedAt: "2026-12-29T18:00:00.000Z",
                rows: [],
              }),
            latestForThread: () => Effect.succeed(null),
          });
          const built = yield* Layer.build(
            InferenceGateway.layer.pipe(
              Layer.provide(InferenceRouting.layer),
              Layer.provide([
                Layer.succeed(HttpClient.HttpClient, upstream),
                settingsLayer,
                registryLayer,
                Layer.succeed(TaskModelRouter.TaskModelRouter, taskRouter),
                InferenceStops.layer.pipe(Layer.provideMerge(requestLog)),
                NodeCrypto.layer,
                Layer.succeed(InferenceAdmission.InferenceAdmission, { admit: () => Effect.void }),
                Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                  resolveInference: () =>
                    Effect.succeed({
                      serverId: cloudId,
                      pinned: cloudConfig,
                      threadId: thread,
                      revoked: Effect.never,
                    }),
                }),
              ]),
            ),
          );
          const gateway = Context.get(built, InferenceGateway.InferenceGateway);
          const requestScope = yield* Scope.make();
          const response = yield* gateway
            .handle(
              HttpServerRequest.fromWeb(
                new Request(`http://gateway.test/inference/${cloudId}/v1/chat/completions`, {
                  method: "POST",
                  headers: {
                    authorization: "Bearer thread-token",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({
                    model: "frontier-cloud-model",
                    stream: true,
                    messages: [{ role: "user", content: "Refactor this function" }],
                  }),
                }),
              ),
            )
            .pipe(Scope.provide(requestScope));
          yield* Stream.runDrain(bodyText(response));
          yield* Scope.close(requestScope, Exit.void);

          expect(response.status).toBe(429);
          expect(response.headers["x-alstead-failover-reason"]).toBeUndefined();
          expect(hookCalls).toHaveLength(0);
          expect(yield* Queue.size(seen)).toBe(1);
          expect((yield* Queue.take(seen)).url).toBe(
            "https://api.cloud.example/v1/chat/completions",
          );
        } finally {
          unregisterHook();
        }
      }),
  );

  it.effect.each(["none", "off"] as const)(
    "suppresses local-lane failover when x-alstead-failover-policy is %s even during Auto-JEV routing",
    (optOutPolicy) =>
      Effect.gen(function* () {
        const seen = yield* Queue.unbounded<Seen>();
        const records = yield* Queue.unbounded<InferenceRequests.InferenceRequestRecord>();
        const hookCalls: Array<TaskModelRouter.UsageLimitFailoverDecision> = [];
        const primaryId = InferenceServerId.make("primary-local");
        const secondaryId = InferenceServerId.make("secondary-local");
        const primaryConfig = {
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "primary-key",
          enabled: true,
        };
        const secondaryConfig = {
          baseUrl: "http://127.0.0.1:11435/v1",
          apiKey: "secondary-key",
          enabled: true,
        };
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = [
          {
            id: primaryId,
            displayName: "Primary Local",
            baseUrl: primaryConfig.baseUrl,
            enabled: true,
            status: "ready",
            onThisComputer: true,
            checkedAt: null,
            engine: "Ollama",
            models: [{ id: "qwen3:8b", servedContextWindow: 32_768 }],
            apiProtocols: ["chat-completions"],
          },
          {
            id: secondaryId,
            displayName: "Secondary Local",
            baseUrl: secondaryConfig.baseUrl,
            enabled: true,
            status: "ready",
            onThisComputer: true,
            checkedAt: null,
            engine: "Ollama",
            models: [{ id: "qwen3-coder:30b", servedContextWindow: 65_536 }],
            apiProtocols: ["chat-completions"],
          },
        ];
        const upstream = HttpClient.make((request, url) =>
          Effect.gen(function* () {
            yield* Queue.offer(seen, {
              url: url.toString(),
              headers: request.headers,
              body: undefined,
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ error: "usage_limit_exhausted" }), {
                status: 429,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        const taskRouter = yield* TaskModelRouter.make({
          ...DEFAULT_TASK_ROUTING_POLICY,
          mode: "auto-jev",
          laneModels: {
            quick: { serverId: primaryId, modelId: "qwen3:8b" },
          },
        });
        const unregisterHook = InferenceGateway.registerSharedTaskRoutingRuntime({
          router: taskRouter,
          onUsageLimitFailover: (decision) => {
            hookCalls.push(decision);
          },
        });
        try {
          const settingsLayer = ServerSettings.layerTest({
            inferenceServers: { [primaryId]: primaryConfig, [secondaryId]: secondaryConfig },
          });
          const registryLayer = Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
            current: Effect.succeed(snapshots),
          });
          const requestLog = Layer.succeed(InferenceRequests.InferenceRequestLog, {
            record: (record) => Queue.offer(records, record).pipe(Effect.asVoid),
            summarize: () =>
              Effect.succeed({
                window: "24h",
                generatedAt: "2026-12-29T18:00:00.000Z",
                rows: [],
              }),
            latestForThread: () => Effect.succeed(null),
          });
          const built = yield* Layer.build(
            InferenceGateway.layer.pipe(
              Layer.provide(InferenceRouting.layer),
              Layer.provide([
                Layer.succeed(HttpClient.HttpClient, upstream),
                settingsLayer,
                registryLayer,
                Layer.succeed(TaskModelRouter.TaskModelRouter, taskRouter),
                InferenceStops.layer.pipe(Layer.provideMerge(requestLog)),
                NodeCrypto.layer,
                Layer.succeed(InferenceAdmission.InferenceAdmission, { admit: () => Effect.void }),
                Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                  resolveInference: () =>
                    Effect.succeed({
                      serverId: primaryId,
                      pinned: primaryConfig,
                      threadId: thread,
                      revoked: Effect.never,
                    }),
                }),
              ]),
            ),
          );
          const gateway = Context.get(built, InferenceGateway.InferenceGateway);
          const requestScope = yield* Scope.make();
          const response = yield* gateway
            .handle(
              HttpServerRequest.fromWeb(
                new Request(`http://gateway.test/inference/${primaryId}/v1/chat/completions`, {
                  method: "POST",
                  headers: {
                    authorization: "Bearer thread-token",
                    "content-type": "application/json",
                    "x-alstead-failover-policy": optOutPolicy,
                  },
                  body: JSON.stringify({
                    model: "auto-jev",
                    stream: true,
                    messages: [{ role: "user", content: "hey thanks!" }],
                  }),
                }),
              ),
            )
            .pipe(Scope.provide(requestScope));
          yield* Stream.runDrain(bodyText(response));
          yield* Scope.close(requestScope, Exit.void);

          expect(response.status).toBe(429);
          expect(response.headers["x-alstead-failover-reason"]).toBeUndefined();
          expect(hookCalls).toHaveLength(0);
          expect(yield* Queue.size(seen)).toBe(1);
          expect((yield* Queue.take(seen)).url).toBe("http://127.0.0.1:11434/v1/chat/completions");
        } finally {
          unregisterHook();
        }
      }),
  );
});
