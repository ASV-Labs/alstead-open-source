import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, InferenceServerId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const environmentId = EnvironmentId.make("environment-1");
const makeFakeHttpServer = (hostname: string, port = 43123) =>
  HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe(hostname, port),
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });
const fakeHttpServer = makeFakeHttpServer("127.0.0.1");
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

const makeRegistry = (now: () => number, httpServer = fakeHttpServer, livenessWindowMs = 100) =>
  McpSessionRegistry.__testing
    .make({
      now,
      livenessWindowMs,
    })
    .pipe(
      Effect.provideService(HttpServer.HttpServer, httpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(NodeServices.layer),
    );

it.effect("stores only a token hash, resolves the bearer token, and revokes by thread", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-1");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    expect(issued.config.endpoint).toBe("http://127.0.0.1:43123/mcp");
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect(token.length).toBeGreaterThan(20);

    const resolved = yield* registry.resolve(token);
    expect(resolved?.thread.threadId).toBe(threadId);
    expect(resolved?.capabilities).toEqual(
      new Set(["preview", "orchestration", "worktree", "pull-requests"]),
    );

    yield* registry.revokeThread(threadId);
    expect(yield* registry.resolve(token)).toBeUndefined();

    timestamp += 2_000;
  }),
);

it.effect("always grants pull-requests and gates browser and device access independently", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const withPreview = yield* registry.issue({
      threadId: ThreadId.make("thread-preview"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    const withoutPreview = yield* registry.issue({
      threadId: ThreadId.make("thread-no-preview"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(),
    });
    const withDevice = yield* registry.issue({
      threadId: ThreadId.make("thread-device"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["device"]),
    });
    const capabilitiesOf = (issued: typeof withPreview) =>
      registry
        .resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, ""))
        .pipe(Effect.map((scope) => [...(scope?.capabilities ?? [])].sort()));

    expect(yield* capabilitiesOf(withPreview)).toEqual([
      "orchestration",
      "preview",
      "pull-requests",
      "worktree",
    ]);
    expect(yield* capabilitiesOf(withoutPreview)).toEqual([
      "orchestration",
      "pull-requests",
      "worktree",
    ]);
    expect(yield* capabilitiesOf(withDevice)).toEqual([
      "device",
      "orchestration",
      "pull-requests",
      "worktree",
    ]);
  }),
);

it.effect("builds MCP endpoints from the bound server host", () =>
  Effect.gen(function* () {
    const cases = [
      ["100.64.0.40", "http://100.64.0.40:43123/mcp"],
      ["0.0.0.0", "http://127.0.0.1:43123/mcp"],
      ["::", "http://127.0.0.1:43123/mcp"],
      ["::1", "http://[::1]:43123/mcp"],
      ["127.0.0.1", "http://127.0.0.1:43123/mcp"],
    ] as const;

    for (const [hostname, expectedEndpoint] of cases) {
      const registry = yield* makeRegistry(() => 1_000, makeFakeHttpServer(hostname));
      const issued = yield* registry.issue({
        threadId: ThreadId.make(`thread-${hostname}`),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      expect(issued.config.endpoint).toBe(expectedEndpoint);
    }
  }),
);

it.effect("expires credentials once their session stops showing signs of life", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-2"),
      providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("keeps a credential alive across turns that never touch an MCP tool", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-3");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    // Well past the liveness window in total, but each turn reports in before
    // it lapses — this is the long-session case that used to lose the toolkit.
    for (let turn = 0; turn < 10; turn += 1) {
      timestamp += 99;
      yield* registry.touch(threadId);
    }

    expect((yield* registry.resolve(token))?.thread.threadId).toBe(threadId);
  }),
);

it.effect("does not keep credentials of other threads alive", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-4"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    timestamp += 99;
    yield* registry.touch(ThreadId.make("thread-unrelated"));
    timestamp += 2;

    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

const rtx = {
  id: InferenceServerId.make("rtx"),
  config: { baseUrl: "http://10.0.0.5:8080/v1", apiKey: "upstream-secret", enabled: true },
};

it.effect("keeps inference credentials apart from MCP and revokes them with the session", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const threadId = ThreadId.make("thread-local");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("pi"),
      capabilities: new Set(),
      inferenceServer: rtx,
    });
    const gateway = issued.config.inferenceGateway;
    expect(gateway?.baseUrl).toBe("http://127.0.0.1:43123/inference/rtx/v1");
    // The upstream key stays on the server; the harness only ever holds a gateway token.
    expect(JSON.stringify(issued.config)).not.toContain("upstream-secret");
    const mcpToken = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    const inferenceToken = gateway!.token;
    expect(inferenceToken).not.toBe(mcpToken);

    expect(yield* registry.resolve(inferenceToken)).toBeUndefined();
    expect(yield* registry.resolveInference(mcpToken)).toBeUndefined();
    const caller = yield* registry.resolveInference(inferenceToken);
    expect(caller).toMatchObject({
      serverId: rtx.id,
      pinned: rtx.config,
      threadId,
      providerSessionId: issued.config.providerSessionId,
      providerInstanceId: ProviderInstanceId.make("pi"),
    });

    const stopped = yield* Effect.forkChild(caller!.revoked);
    yield* registry.revokeProviderSession(issued.config.providerSessionId);
    yield* Fiber.join(stopped);
    expect(yield* registry.resolveInference(inferenceToken)).toBeUndefined();

    const reissued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("pi"),
      inferenceServer: rtx,
    });
    yield* registry.revokeThread(threadId);
    expect(
      yield* registry.resolveInference(reissued.config.inferenceGateway!.token),
    ).toBeUndefined();

    const unlinked = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("pi"),
    });
    expect(unlinked.config.inferenceGateway).toBeUndefined();
  }),
);

it.effect("background inference credentials have no thread, expire, and end with their scope", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp, fakeHttpServer, 24 * 60 * 60 * 1_000);
    const scope = yield* Scope.make();
    const background = yield* registry.issueBackgroundInference(rtx).pipe(Scope.provide(scope));
    expect(background.baseUrl).toBe("http://127.0.0.1:43123/inference/rtx/v1");
    expect(yield* registry.resolve(background.token)).toBeUndefined();
    const caller = yield* registry.resolveInference(background.token);
    expect(caller).toMatchObject({ serverId: rtx.id, pinned: rtx.config });
    expect(caller?.threadId).toBeUndefined();
    expect(caller?.providerInstanceId).toBeUndefined();
    yield* Scope.close(scope, Exit.void);
    yield* caller!.revoked;
    expect(yield* registry.resolveInference(background.token)).toBeUndefined();

    const lingering = yield* registry
      .issueBackgroundInference(rtx)
      .pipe(Scope.provide(yield* Scope.make()));
    timestamp += 15 * 60 * 1_000 + 1;
    expect(yield* registry.resolveInference(lingering.token)).toBeUndefined();

    // An instance's shared harness keeps its credential until its process scope closes, even
    // after idling longer than the liveness window.
    const process = yield* Scope.make();
    const held = yield* registry
      .issueBackgroundInference(rtx, ProviderInstanceId.make("opencode"))
      .pipe(Scope.provide(process));
    timestamp += 60 * 60 * 1_000;
    expect((yield* registry.resolveInference(held.token))?.providerInstanceId).toBe(
      ProviderInstanceId.make("opencode"),
    );
    timestamp += 3 * 24 * 60 * 60 * 1_000;
    expect((yield* registry.resolveInference(held.token))?.providerInstanceId).toBe(
      ProviderInstanceId.make("opencode"),
    );
    yield* Scope.close(process, Exit.void);
    expect(yield* registry.resolveInference(held.token)).toBeUndefined();
  }),
);

it.effect("shutting the registry down stops every running gateway request", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-shutdown"),
      providerInstanceId: ProviderInstanceId.make("pi"),
      inferenceServer: rtx,
    });
    const caller = yield* registry.resolveInference(issued.config.inferenceGateway!.token);
    const done = yield* Deferred.make<void>();
    yield* caller!.revoked.pipe(
      Effect.andThen(Deferred.succeed(done, undefined)),
      Effect.forkChild,
    );
    yield* registry.revokeAll;
    yield* Deferred.await(done);
  }),
);

it.effect("a thread's gateway credential still ages out with its session", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-idle");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("opencode"),
      inferenceServer: rtx,
    });
    const token = issued.config.inferenceGateway!.token;
    timestamp += 101;
    expect(yield* registry.resolveInference(token)).toBeUndefined();
    expect(yield* registry.threadInferenceRevoked(threadId)).toBeUndefined();
  }),
);

it.effect("a thread's live gateway credential tells when its session stops", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const threadId = ThreadId.make("thread-stops");
    expect(yield* registry.threadInferenceRevoked(threadId)).toBeUndefined();
    yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("opencode"),
      inferenceServer: rtx,
    });
    const stopped = yield* registry.threadInferenceRevoked(threadId);
    expect(stopped).toBeDefined();
    const done = yield* Deferred.make<void>();
    yield* stopped!.pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.forkChild);
    yield* registry.revokeThread(threadId);
    yield* Deferred.await(done);
    expect(yield* registry.threadInferenceRevoked(threadId)).toBeUndefined();
  }),
);

it.effect("names a harness session's thread only within its own instance", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const instance = ProviderInstanceId.make("opencode");
    const scope = yield* Scope.make();
    yield* registry
      .attributeHarnessSessions(instance, (session) =>
        session === "ses_1" ? ThreadId.make("thread-a") : undefined,
      )
      .pipe(Scope.provide(scope));
    expect(yield* registry.harnessSessionThread(instance, "ses_1")).toBe(ThreadId.make("thread-a"));
    expect(yield* registry.harnessSessionThread(instance, "ses_2")).toBeUndefined();
    expect(
      yield* registry.harnessSessionThread(ProviderInstanceId.make("other"), "ses_1"),
    ).toBeUndefined();
    yield* Scope.close(scope, Exit.void);
    expect(yield* registry.harnessSessionThread(instance, "ses_1")).toBeUndefined();
  }),
);
