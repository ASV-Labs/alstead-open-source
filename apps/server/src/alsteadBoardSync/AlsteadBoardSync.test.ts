import type { AgentBoardSnapshot, BoardCardReviewInput } from "@alstead/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { AgentBoardService } from "../agentBoard/AgentBoardService.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AlsteadBoardSync from "./AlsteadBoardSync.ts";

interface SentRequest {
  readonly url: string;
  readonly decisions: ReadonlyArray<{
    readonly cardId: string;
    readonly kind: "accept" | "send_back";
    readonly note?: string;
  }>;
}

const emptySnapshot: AgentBoardSnapshot = {
  agents: [],
  cards: [],
  projectSettings: [],
} as unknown as AgentBoardSnapshot;

const reviewWaitingSnapshot = (cardId: string): AgentBoardSnapshot =>
  ({
    agents: [],
    cards: [
      {
        id: cardId,
        projectId: "proj-1",
        title: "Review me",
        doneWhen: "done",
        notes: "",
        agentId: null,
        status: "waiting",
        waitingOn: { type: "you", reason: "review", message: "ready" },
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    ],
    projectSettings: [],
  }) as unknown as AgentBoardSnapshot;

const makeSecretStore = () =>
  Effect.gen(function* () {
    const store = yield* Ref.make(new Map<string, Uint8Array>());
    return Layer.succeed(
      ServerSecretStore.ServerSecretStore,
      ServerSecretStore.ServerSecretStore.of({
        get: (name) => Ref.get(store).pipe(Effect.map((m) => Option.fromUndefinedOr(m.get(name)))),
        set: (name, value) =>
          Ref.update(store, (m) => {
            const next = new Map(m);
            next.set(name, Uint8Array.from(value));
            return next;
          }),
        create: (name, value) =>
          Ref.update(store, (m) => {
            const next = new Map(m);
            next.set(name, Uint8Array.from(value));
            return next;
          }),
        getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
        remove: (name) =>
          Ref.update(store, (m) => {
            const next = new Map(m);
            next.delete(name);
            return next;
          }),
      }),
    );
  });

const makeBoardLayer = (input?: {
  readonly snapshot?: Effect.Effect<AgentBoardSnapshot>;
  readonly reviews?: Ref.Ref<ReadonlyArray<BoardCardReviewInput>>;
}) =>
  Layer.succeed(
    AgentBoardService,
    AgentBoardService.of({
      snapshot: () => input?.snapshot ?? Effect.succeed(emptySnapshot),
      subscribe: () => Stream.empty,
      reviewCard: (review: BoardCardReviewInput) =>
        input?.reviews
          ? Ref.update(input.reviews, (all) => [...all, review]).pipe(
              Effect.as({ snapshot: emptySnapshot }),
            )
          : Effect.succeed({ snapshot: emptySnapshot }),
    } as unknown as AgentBoardService["Service"]),
  );

const rpcReply = (
  request: HttpClientRequest.HttpClientRequest,
  payload: Record<string, unknown>,
  status = 200,
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
        },
      }),
      { status, headers: { "content-type": "application/json" } },
    ),
  );

const parseSent = (request: HttpClientRequest.HttpClientRequest): SentRequest => {
  const body = request.body;
  let decisions: SentRequest["decisions"] = [];
  if (body._tag === "Uint8Array") {
    const parsed = JSON.parse(new TextDecoder().decode(body.body)) as {
      params?: { arguments?: { decisions?: SentRequest["decisions"] } };
    };
    decisions = parsed.params?.arguments?.decisions ?? [];
  }
  return { url: request.url, decisions };
};

it.effect("persists offline pending decisions across restart and clears them after ack", () =>
  Effect.gen(function* () {
    const secretLayer = yield* makeSecretStore();
    const sent = yield* Ref.make<ReadonlyArray<SentRequest>>([]);
    const offline = yield* Ref.make(true);

    const makeHttp = () =>
      HttpClient.make((request) =>
        Effect.gen(function* () {
          const parsed = parseSent(request);
          yield* Ref.update(sent, (all) => [...all, parsed]);
          if (yield* Ref.get(offline)) {
            return HttpClientResponse.fromWeb(
              request,
              new Response("unavailable", { status: 503 }),
            );
          }
          return rpcReply(request, {
            decisions: [],
            applied: parsed.decisions.map((d) => ({ cardId: d.cardId, ok: true })),
            alsteadCards: [],
          });
        }),
      );

    // First instance queues a decision while offline.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sync = yield* AlsteadBoardSync.AlsteadBoardSync;
        yield* sync.configure({
          alsteadUrl: "https://alstead-a.example",
          computer: "MacBook",
          key: "key-a",
        });
        yield* sync.decide({ cardId: "c-offline", decision: "accept" });
      }).pipe(
        Effect.provide(
          AlsteadBoardSync.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                secretLayer,
                makeBoardLayer(),
                Layer.succeed(HttpClient.HttpClient, makeHttp()),
              ),
            ),
          ),
        ),
      ),
    );

    // Rebuilt instance comes back online and sends another decision; c-offline MUST still be sent.
    yield* Ref.set(offline, false);
    yield* Ref.set(sent, []);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sync = yield* AlsteadBoardSync.AlsteadBoardSync;
        yield* sync.decide({ cardId: "c-after-restart", decision: "accept" });
      }).pipe(
        Effect.provide(
          AlsteadBoardSync.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                secretLayer,
                makeBoardLayer(),
                Layer.succeed(HttpClient.HttpClient, makeHttp()),
              ),
            ),
          ),
        ),
      ),
    );

    const batches = yield* Ref.get(sent);
    const ids = batches.flatMap((b) => b.decisions.map((d) => d.cardId));
    assert.include(ids, "c-offline");
    assert.include(ids, "c-after-restart");
  }),
);

it.effect(
  "keeps newer concurrent decide() update for the same cardId while syncOnce is in flight",
  () =>
    Effect.gen(function* () {
      const secretLayer = yield* makeSecretStore();
      const sent = yield* Ref.make<ReadonlyArray<SentRequest>>([]);
      const oldInFlight = yield* Deferred.make<void>();
      const releaseOld = yield* Deferred.make<void>();
      const heldOnce = yield* Ref.make(false);

      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const parsed = parseSent(request);
          yield* Ref.update(sent, (all) => [...all, parsed]);
          const hasOld = parsed.decisions.some((d) => d.note === "OLD note");
          if (hasOld && !(yield* Ref.get(heldOnce))) {
            yield* Ref.set(heldOnce, true);
            yield* Deferred.succeed(oldInFlight, undefined);
            yield* Deferred.await(releaseOld);
          }
          return rpcReply(request, {
            decisions: [],
            applied: parsed.decisions.map((d) => ({ cardId: d.cardId, ok: true })),
            alsteadCards: [],
          });
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* AlsteadBoardSync.AlsteadBoardSync;
          yield* sync.configure({
            alsteadUrl: "https://alstead-a.example",
            computer: "MacBook",
            key: "key-a",
          });
          const first = yield* Effect.forkChild(
            sync.decide({ cardId: "c-race", decision: "send_back", note: "OLD note" }),
          );
          yield* Deferred.await(oldInFlight);
          const second = yield* Effect.forkChild(
            sync.decide({ cardId: "c-race", decision: "send_back", note: "NEW note" }),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseOld, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
        }).pipe(
          Effect.provide(
            AlsteadBoardSync.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  secretLayer,
                  makeBoardLayer(),
                  Layer.succeed(HttpClient.HttpClient, http),
                ),
              ),
            ),
          ),
        ),
      );

      const notes = (yield* Ref.get(sent)).flatMap((b) => b.decisions.map((d) => d.note));
      assert.deepEqual(notes, ["OLD note", "NEW note"]);
    }),
);

it.effect("retries pending decision on transient applied ok:false store_unavailable error", () =>
  Effect.gen(function* () {
    const secretLayer = yield* makeSecretStore();
    const sent = yield* Ref.make<ReadonlyArray<SentRequest>>([]);
    const failOnce = yield* Ref.make(true);

    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const parsed = parseSent(request);
        yield* Ref.update(sent, (all) => [...all, parsed]);
        const shouldFail = yield* Ref.get(failOnce);
        if (shouldFail && parsed.decisions.some((d) => d.cardId === "c1")) {
          yield* Ref.set(failOnce, false);
          return rpcReply(request, {
            decisions: [],
            applied: [{ cardId: "c1", ok: false, error: "store_unavailable" }],
            alsteadCards: [],
          });
        }
        return rpcReply(request, {
          decisions: [],
          applied: parsed.decisions.map((d) => ({ cardId: d.cardId, ok: true })),
          alsteadCards: [],
        });
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const sync = yield* AlsteadBoardSync.AlsteadBoardSync;
        yield* sync.configure({
          alsteadUrl: "https://alstead-a.example",
          computer: "MacBook",
          key: "key-a",
        });
        yield* sync.decide({ cardId: "c1", decision: "send_back", note: "fix tests" });
        yield* sync.decide({ cardId: "c2", decision: "accept" });
      }).pipe(
        Effect.provide(
          AlsteadBoardSync.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                secretLayer,
                makeBoardLayer(),
                Layer.succeed(HttpClient.HttpClient, http),
              ),
            ),
          ),
        ),
      ),
    );

    const batches = yield* Ref.get(sent);
    const lastBatchIds = batches.at(-1)?.decisions.map((d) => d.cardId) ?? [];
    assert.include(lastBatchIds, "c1");
    assert.include(lastBatchIds, "c2");
  }),
);

it.effect(
  "isolates pending decisions across workspaces and prevents clear() races with in-flight syncOnce",
  () =>
    Effect.gen(function* () {
      const secretLayer = yield* makeSecretStore();
      const sent = yield* Ref.make<ReadonlyArray<SentRequest>>([]);
      const reviews = yield* Ref.make<ReadonlyArray<BoardCardReviewInput>>([]);
      const inFlight = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const mode = yield* Ref.make<"offline" | "hold_reply" | "ok">("offline");

      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const parsed = parseSent(request);
          yield* Ref.update(sent, (all) => [...all, parsed]);
          const currentMode = yield* Ref.get(mode);
          if (currentMode === "offline") {
            return HttpClientResponse.fromWeb(request, new Response("offline", { status: 503 }));
          }
          if (
            currentMode === "hold_reply" &&
            parsed.decisions.some((d) => d.cardId === "c-cancel-me")
          ) {
            yield* Ref.set(mode, "ok");
            yield* Deferred.succeed(inFlight, undefined);
            yield* Deferred.await(release);
            return rpcReply(request, {
              decisions: [{ cardId: "c-local", kind: "accept" }],
              applied: [],
              alsteadCards: [],
            });
          }
          return rpcReply(request, {
            decisions: [],
            applied: parsed.decisions.map((d) => ({ cardId: d.cardId, ok: true })),
            alsteadCards: [],
          });
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* AlsteadBoardSync.AlsteadBoardSync;
          yield* sync.configure({
            alsteadUrl: "https://alstead-a.example",
            computer: "MacBook",
            key: "key-a",
          });
          yield* sync.decide({ cardId: "c-ws-a", decision: "accept" });

          // Switch to workspace B: c-ws-a MUST NOT leak to alstead-b.example.
          yield* Ref.set(mode, "ok");
          yield* Ref.set(sent, []);
          yield* sync.configure({
            alsteadUrl: "https://alstead-b.example",
            computer: "MacBook",
            key: "key-b",
          });
          const wsBBatches = yield* Ref.get(sent);
          assert.deepEqual(
            wsBBatches.flatMap((b) => b.decisions),
            [],
          );

          // Hold an in-flight syncOnce reply, clear(), release HTTP -> no stale reviewCard applied!
          yield* Ref.set(mode, "hold_reply");
          const pendingSync = yield* Effect.forkChild(
            sync.decide({ cardId: "c-cancel-me", decision: "accept" }),
          );
          yield* Deferred.await(inFlight);
          const cleared = yield* sync.clear();
          assert.equal(cleared.configured, false);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(pendingSync);
          assert.deepEqual(yield* Ref.get(reviews), []);
        }).pipe(
          Effect.provide(
            AlsteadBoardSync.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  secretLayer,
                  makeBoardLayer({
                    snapshot: Effect.succeed(reviewWaitingSnapshot("c-local")),
                    reviews,
                  }),
                  Layer.succeed(HttpClient.HttpClient, http),
                ),
              ),
            ),
          ),
        ),
      );
    }),
);

it.effect(
  "discards stale syncOnce failure from workspace A after configure(B) runs mid-flight",
  () =>
    Effect.gen(function* () {
      const secretLayer = yield* makeSecretStore();
      const wsAInFlight = yield* Deferred.make<void>();
      const releaseWsA = yield* Deferred.make<void>();
      const wsBInFlight = yield* Deferred.make<void>();
      const releaseWsB = yield* Deferred.make<void>();

      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.includes("alstead-a.example")) {
            yield* Deferred.succeed(wsAInFlight, undefined);
            yield* Deferred.await(releaseWsA);
            return HttpClientResponse.fromWeb(
              request,
              new Response("unauthorized", { status: 401 }),
            );
          }
          yield* Deferred.succeed(wsBInFlight, undefined);
          yield* Deferred.await(releaseWsB);
          return rpcReply(request, { decisions: [], applied: [], alsteadCards: [] });
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* AlsteadBoardSync.AlsteadBoardSync;
          const cfgA = yield* Effect.forkChild(
            sync.configure({
              alsteadUrl: "https://alstead-a.example",
              computer: "MacBook",
              key: "key-a",
            }),
          );
          yield* Deferred.await(wsAInFlight);

          const cfgB = yield* Effect.forkChild(
            sync.configure({
              alsteadUrl: "https://alstead-b.example",
              computer: "MacBook",
              key: "key-b",
            }),
          );
          // Wait until configure(B) has committed its config and bumped generation.
          for (let i = 0; i < 20; i += 1) {
            const st = yield* sync.status();
            if (st.alsteadUrl === "https://alstead-b.example") break;
            yield* Effect.yieldNow;
          }

          // Release A with HTTP 401 while B's HTTP request stays paused.
          yield* Deferred.succeed(releaseWsA, undefined);
          yield* Fiber.join(cfgA);
          yield* Deferred.await(wsBInFlight);

          const midFlightStatus = yield* sync.status();
          assert.equal(midFlightStatus.alsteadUrl, "https://alstead-b.example");
          assert.equal(midFlightStatus.lastError, null);

          yield* Deferred.succeed(releaseWsB, undefined);
          yield* Fiber.join(cfgB);
        }).pipe(
          Effect.provide(
            AlsteadBoardSync.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  secretLayer,
                  makeBoardLayer(),
                  Layer.succeed(HttpClient.HttpClient, http),
                ),
              ),
            ),
          ),
        ),
      );
    }),
);

it.effect("retries decisions omitted from reply.applied with bounded attempts", () =>
  Effect.gen(function* () {
    const secretLayer = yield* makeSecretStore();
    const sent = yield* Ref.make<ReadonlyArray<SentRequest>>([]);
    const omit = yield* Ref.make(true);

    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const parsed = parseSent(request);
        yield* Ref.update(sent, (all) => [...all, parsed]);
        if (yield* Ref.get(omit)) {
          return rpcReply(request, { decisions: [], applied: [], alsteadCards: [] });
        }
        return rpcReply(request, {
          decisions: [],
          applied: parsed.decisions.map((d) => ({ cardId: d.cardId, ok: true })),
          alsteadCards: [],
        });
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const sync = yield* AlsteadBoardSync.AlsteadBoardSync;
        yield* sync.configure({
          alsteadUrl: "https://alstead-a.example",
          computer: "MacBook",
          key: "key-a",
        });

        const afterOmit = yield* sync.decide({ cardId: "c-omitted", decision: "accept" });
        assert.include(afterOmit.lastError ?? "", "not acknowledged");

        // Next sync acknowledges all sent decisions; c-omitted MUST be re-sent and cleared.
        yield* Ref.set(omit, false);
        yield* Ref.set(sent, []);
        const afterAck = yield* sync.decide({ cardId: "c-other", decision: "accept" });
        assert.equal(afterAck.lastError, null);
        const reSentIds = (yield* Ref.get(sent)).flatMap((b) => b.decisions.map((d) => d.cardId));
        assert.include(reSentIds, "c-omitted");
        assert.include(reSentIds, "c-other");

        // Exhaust MAX_DECISION_RETRY_ATTEMPTS (5) omitted replies; item must stop retrying.
        yield* Ref.set(omit, true);
        yield* sync.decide({ cardId: "c-exhaust", decision: "accept" });
        yield* sync.decide({ cardId: "c-trigger-1", decision: "accept" });
        yield* sync.decide({ cardId: "c-trigger-2", decision: "accept" });
        yield* sync.decide({ cardId: "c-trigger-3", decision: "accept" });
        yield* sync.decide({ cardId: "c-trigger-4", decision: "accept" });
        yield* Ref.set(sent, []);
        yield* sync.decide({ cardId: "c-after-max", decision: "accept" });
        const afterMaxIds = (yield* Ref.get(sent)).flatMap((b) => b.decisions.map((d) => d.cardId));
        assert.notInclude(afterMaxIds, "c-exhaust");
      }).pipe(
        Effect.provide(
          AlsteadBoardSync.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                secretLayer,
                makeBoardLayer(),
                Layer.succeed(HttpClient.HttpClient, http),
              ),
            ),
          ),
        ),
      ),
    );
  }),
);
