// @effect-diagnostics-next-line nodeBuiltinImport:off -- Node crypto hashes workspace key for scoped offline queue persistence without duplicating the bearer token on disk.
import * as NodeCrypto from "node:crypto";
import {
  AlsteadBoardSyncError,
  type AlsteadBoardSyncConfigureInput,
  type AlsteadBoardSyncDecideInput,
  type AlsteadBoardSyncStatus,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { AgentBoardService } from "../agentBoard/AgentBoardService.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { forkParked } from "../serverActivation.ts";
import {
  isRetryableSyncError,
  mcpEndpoint,
  parseSyncReply,
  reviewsToApply,
  syncRequestBody,
  toSyncCards,
  type PendingDecision,
} from "./syncProtocol.ts";

/**
 * Board sync with Alstead Online (see syncProtocol.ts). Off until the owner saves a Board sync
 * key; then it syncs every 30 seconds, two seconds after a Board change, and right after an answer.
 */
export class AlsteadBoardSync extends Context.Service<
  AlsteadBoardSync,
  {
    readonly status: () => Effect.Effect<AlsteadBoardSyncStatus, AlsteadBoardSyncError>;
    readonly configure: (
      input: AlsteadBoardSyncConfigureInput,
    ) => Effect.Effect<AlsteadBoardSyncStatus, AlsteadBoardSyncError>;
    readonly clear: () => Effect.Effect<AlsteadBoardSyncStatus, AlsteadBoardSyncError>;
    readonly decide: (
      input: AlsteadBoardSyncDecideInput,
    ) => Effect.Effect<AlsteadBoardSyncStatus, AlsteadBoardSyncError>;
  }
>()("@alstead/server/alsteadBoardSync/AlsteadBoardSync") {}

const SECRET_NAME = "alstead-board-sync";
const PENDING_SECRET_NAME = "alstead-board-sync-pending";
const SYNC_EVERY = Duration.seconds(30);
const SYNC_TIMEOUT = Duration.seconds(20);
const MAX_DECISION_RETRY_ATTEMPTS = 5;

const StoredConfig = Schema.Struct({
  alsteadUrl: Schema.String,
  computer: Schema.String,
  key: Schema.String,
});
type StoredConfig = typeof StoredConfig.Type;
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(StoredConfig));
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(StoredConfig));

const StoredPendingDecision = Schema.Struct({
  seq: Schema.Number,
  cardId: Schema.String,
  kind: Schema.Literals(["accept", "send_back"]),
  note: Schema.optionalKey(Schema.String),
  attempts: Schema.Number,
});
type StoredPendingDecision = typeof StoredPendingDecision.Type;

const StoredPendingQueue = Schema.Struct({
  workspaceHash: Schema.String,
  nextSeq: Schema.Number,
  items: Schema.Array(StoredPendingDecision),
});
type StoredPendingQueue = typeof StoredPendingQueue.Type;
const decodePendingQueue = Schema.decodeUnknownOption(Schema.fromJsonString(StoredPendingQueue));
const encodePendingQueue = Schema.encodeSync(Schema.fromJsonString(StoredPendingQueue));

const EMPTY_PENDING: StoredPendingQueue = { workspaceHash: "", nextSeq: 1, items: [] };

function workspaceHashFor(config: StoredConfig): string {
  const endpoint = mcpEndpoint(config.alsteadUrl);
  return NodeCrypto.createHash("sha256").update(`${endpoint}\u0000${config.key}`).digest("hex");
}

function toWireDecision(entry: StoredPendingDecision): PendingDecision {
  return {
    cardId: entry.cardId,
    kind: entry.kind,
    ...(entry.note !== undefined ? { note: entry.note } : {}),
  };
}

type State = {
  readonly lastSyncAt: number | null;
  readonly lastError: string | null;
  readonly alsteadCards: AlsteadBoardSyncStatus["alsteadCards"];
};
const EMPTY: State = { lastSyncAt: null, lastError: null, alsteadCards: [] };

const syncError = (message: string, cause?: unknown) =>
  new AlsteadBoardSyncError({ message, ...(cause === undefined ? {} : { cause }) });

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const board = yield* AgentBoardService;
  const http = yield* HttpClient.HttpClient;
  const state = yield* Ref.make<State>(EMPTY);
  const generation = yield* Ref.make(0);
  // Short lock strictly for local state/pending/secret updates (never held across HTTP).
  const stateLock = yield* Semaphore.make(1);
  // Serializes outbound syncOnce HTTP round-trips so they never overlap.
  const gate = yield* Semaphore.make(1);

  const readConfig = secrets.get(SECRET_NAME).pipe(
    Effect.map((bytes) =>
      Option.flatMap(bytes, (value) => decodeConfig(new TextDecoder().decode(value))),
    ),
    Effect.mapError((cause) => syncError("Couldn't read the Board sync settings.", cause)),
  );

  const readPersistedPending = secrets.get(PENDING_SECRET_NAME).pipe(
    Effect.map((bytes) =>
      Option.flatMap(bytes, (value) => decodePendingQueue(new TextDecoder().decode(value))),
    ),
    Effect.catchCause(() => Effect.succeedNone),
  );

  const persistPending = (queue: StoredPendingQueue) =>
    queue.items.length === 0
      ? secrets.remove(PENDING_SECRET_NAME).pipe(Effect.catchCause(() => Effect.void))
      : secrets
          .set(PENDING_SECRET_NAME, new TextEncoder().encode(encodePendingQueue(queue)))
          .pipe(Effect.catchCause(() => Effect.void));

  const initialConfig = yield* readConfig.pipe(
    Effect.orElseSucceed(() => Option.none<StoredConfig>()),
  );
  const initialPendingRaw = yield* readPersistedPending;
  const initialPending: StoredPendingQueue = (() => {
    if (Option.isNone(initialPendingRaw)) return EMPTY_PENDING;
    if (Option.isNone(initialConfig)) return EMPTY_PENDING;
    try {
      const expectedHash = workspaceHashFor(initialConfig.value);
      return initialPendingRaw.value.workspaceHash === expectedHash
        ? initialPendingRaw.value
        : EMPTY_PENDING;
    } catch {
      return EMPTY_PENDING;
    }
  })();
  const pending = yield* Ref.make<StoredPendingQueue>(initialPending);

  const statusOf = (
    config: Option.Option<StoredConfig>,
    current: State,
  ): AlsteadBoardSyncStatus => ({
    configured: Option.isSome(config),
    alsteadUrl: Option.isSome(config) ? config.value.alsteadUrl : null,
    computer: Option.isSome(config) ? config.value.computer : null,
    lastSyncAt: current.lastSyncAt,
    lastError: current.lastError,
    alsteadCards: Option.isSome(config) ? current.alsteadCards : [],
  });

  const status = () =>
    Effect.gen(function* () {
      return statusOf(yield* readConfig, yield* Ref.get(state));
    });

  /** One round trip. Failures land in lastError; the loop keeps going. */
  const syncOnce = gate.withPermits(1)(
    Effect.gen(function* () {
      const gen = yield* Ref.get(generation);
      yield* Effect.gen(function* () {
        const config = yield* readConfig;
        if (Option.isNone(config)) return;
        const expectedWorkspaceHash = yield* Effect.try({
          try: () => workspaceHashFor(config.value),
          catch: (cause) =>
            syncError(cause instanceof Error ? cause.message : "Bad Alstead address.", cause),
        });
        const snapshot = yield* board.snapshot();
        const sentEntries = yield* stateLock.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* Ref.get(generation)) !== gen) return null;
            const current = yield* Ref.get(pending);
            if (current.workspaceHash !== expectedWorkspaceHash) {
              return [] as ReadonlyArray<StoredPendingDecision>;
            }
            return current.items;
          }),
        );
        if (sentEntries === null) return;
        const endpoint = yield* Effect.try({
          try: () => mcpEndpoint(config.value.alsteadUrl),
          catch: (cause) =>
            syncError(cause instanceof Error ? cause.message : "Bad Alstead address.", cause),
        });
        const response = yield* http
          .execute(
            HttpClientRequest.post(endpoint).pipe(
              HttpClientRequest.bearerToken(config.value.key),
              HttpClientRequest.setHeader("accept", "application/json"),
              HttpClientRequest.bodyJsonUnsafe(
                syncRequestBody({
                  computer: config.value.computer,
                  cards: toSyncCards(snapshot),
                  decisions: sentEntries.map(toWireDecision),
                }),
              ),
            ),
          )
          .pipe(
            Effect.timeout(SYNC_TIMEOUT),
            Effect.mapError((cause) => syncError("Couldn't reach Alstead Online.", cause)),
          );
        if (response.status === 401 || response.status === 403) {
          return yield* syncError("Alstead Online didn't accept the Board sync key.");
        }
        if (response.status >= 400) {
          return yield* syncError(`Alstead Online answered ${response.status}.`);
        }
        const body = yield* response.json.pipe(
          Effect.timeout(SYNC_TIMEOUT),
          Effect.mapError((cause) =>
            syncError("Alstead Online sent a reply Workshop can't read.", cause),
          ),
        );
        const reply = yield* Effect.try({
          try: () => parseSyncReply(body),
          catch: (cause) =>
            syncError(
              cause instanceof Error ? cause.message : "Alstead Online refused the sync.",
              cause,
            ),
        });

        // Discard stale replies if clear() or configure() ran while HTTP was in flight.
        const appliedRefusal = yield* stateLock.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* Ref.get(generation)) !== gen) return { stale: true as const };
            const sentBySeq = new Map(sentEntries.map((entry) => [entry.seq, entry] as const));
            const appliedByCard = new Map(reply.applied.map((a) => [a.cardId, a] as const));
            const currentQueue = yield* Ref.get(pending);
            let omittedRefused:
              | { readonly cardId: string; readonly ok: false; readonly error: string }
              | undefined;
            if (currentQueue.workspaceHash === expectedWorkspaceHash) {
              const nextItems: StoredPendingDecision[] = [];
              for (const item of currentQueue.items) {
                const sent = sentBySeq.get(item.seq);
                if (sent === undefined) {
                  // Newer concurrent decision for the same or another card: keep it queued.
                  nextItems.push(item);
                  continue;
                }
                const appliedEntry = appliedByCard.get(item.cardId);
                if (appliedEntry === undefined) {
                  // Omitted from reply.applied: retry up to MAX_DECISION_RETRY_ATTEMPTS and surface error.
                  if (item.attempts + 1 < MAX_DECISION_RETRY_ATTEMPTS) {
                    nextItems.push({ ...item, attempts: item.attempts + 1 });
                  }
                  omittedRefused ??= {
                    cardId: item.cardId,
                    ok: false,
                    error: "not acknowledged",
                  };
                  continue;
                }
                if (
                  !appliedEntry.ok &&
                  isRetryableSyncError(appliedEntry.error) &&
                  item.attempts + 1 < MAX_DECISION_RETRY_ATTEMPTS
                ) {
                  // Transient failure: keep in queue for retry with bounded attempts.
                  nextItems.push({ ...item, attempts: item.attempts + 1 });
                }
              }
              const updatedQueue: StoredPendingQueue = {
                workspaceHash: currentQueue.workspaceHash,
                nextSeq: currentQueue.nextSeq,
                items: nextItems,
              };
              yield* Ref.set(pending, updatedQueue);
              yield* persistPending(updatedQueue);
            }
            return {
              stale: false as const,
              refused: reply.applied.find((a) => !a.ok) ?? omittedRefused,
            };
          }),
        );
        if (appliedRefusal.stale) return;

        // Re-read the local board snapshot so we never apply a stale review to a card that
        // changed or restarted while the HTTP round-trip was in flight.
        const freshSnapshot = yield* board.snapshot();
        for (const review of reviewsToApply(freshSnapshot, reply.decisions)) {
          if ((yield* Ref.get(generation)) !== gen) return;
          yield* board.reviewCard(review).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Board sync: couldn't apply an answer from Alstead Online", {
                cardId: review.id,
                cause,
              }),
            ),
          );
        }
        const now = yield* Clock.currentTimeMillis;
        yield* stateLock.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* Ref.get(generation)) !== gen) return;
            yield* Ref.set(state, {
              lastSyncAt: now,
              lastError: appliedRefusal.refused
                ? `An answer on an Alstead Online card didn't go through (${appliedRefusal.refused.error ?? "refused"}).`
                : null,
              alsteadCards: reply.alsteadCards,
            });
          }),
        );
      }).pipe(
        Effect.catch((error) =>
          stateLock.withPermits(1)(
            Effect.gen(function* () {
              // Discard stale failures if clear() or configure() ran while HTTP was in flight.
              if ((yield* Ref.get(generation)) !== gen) return;
              const currentConfig = yield* readConfig.pipe(
                Effect.orElseSucceed(() => Option.none<StoredConfig>()),
              );
              if (Option.isNone(currentConfig)) return;
              yield* Ref.update(state, (current) => ({
                ...current,
                lastError:
                  error._tag === "AlsteadBoardSyncError"
                    ? error.message
                    : "Couldn't read this computer's Board.",
              }));
            }),
          ),
        ),
      );
    }),
  );

  const configure = (input: AlsteadBoardSyncConfigureInput) =>
    Effect.gen(function* () {
      yield* Effect.try({
        try: () => mcpEndpoint(input.alsteadUrl),
        catch: (cause) =>
          syncError(cause instanceof Error ? cause.message : "Bad Alstead address.", cause),
      });
      const value: StoredConfig = {
        alsteadUrl: input.alsteadUrl,
        computer: input.computer,
        key: input.key,
      };
      const nextHash = workspaceHashFor(value);
      yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const prev = yield* readConfig;
          const workspaceChanged =
            Option.isNone(prev) ||
            (() => {
              try {
                return workspaceHashFor(prev.value) !== nextHash;
              } catch {
                return true;
              }
            })();
          yield* secrets
            .set(SECRET_NAME, new TextEncoder().encode(encodeConfig(value)))
            .pipe(
              Effect.mapError((cause) =>
                syncError("Couldn't save the Board sync settings.", cause),
              ),
            );
          yield* Ref.update(generation, (g) => g + 1);
          if (workspaceChanged) {
            const resetQueue: StoredPendingQueue = {
              workspaceHash: nextHash,
              nextSeq: 1,
              items: [],
            };
            yield* Ref.set(pending, resetQueue);
            yield* persistPending(resetQueue);
          }
          yield* Ref.set(state, EMPTY);
        }),
      );
      yield* syncOnce;
      return yield* status();
    });

  const clear = () =>
    stateLock.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.update(generation, (g) => g + 1);
        yield* secrets
          .remove(SECRET_NAME)
          .pipe(Effect.mapError((cause) => syncError("Couldn't turn Board sync off.", cause)));
        yield* secrets.remove(PENDING_SECRET_NAME).pipe(Effect.catchCause(() => Effect.void));
        yield* Ref.set(state, EMPTY);
        yield* Ref.set(pending, EMPTY_PENDING);
        return yield* status();
      }),
    );

  const decide = (input: AlsteadBoardSyncDecideInput) =>
    Effect.gen(function* () {
      if (input.decision === "send_back" && !input.note?.trim()) {
        return yield* syncError("Say what should change before sending it back.");
      }
      const note = input.note?.trim();
      yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const config = yield* readConfig;
          if (Option.isNone(config)) {
            return yield* syncError("Board sync isn't set up yet.");
          }
          const wsHash = yield* Effect.try({
            try: () => workspaceHashFor(config.value),
            catch: (cause) =>
              syncError(cause instanceof Error ? cause.message : "Bad Alstead address.", cause),
          });
          const current = yield* Ref.get(pending);
          const baseItems =
            current.workspaceHash === wsHash
              ? current.items.filter((d) => d.cardId !== input.cardId)
              : [];
          const seq = current.workspaceHash === wsHash ? current.nextSeq : 1;
          const nextQueue: StoredPendingQueue = {
            workspaceHash: wsHash,
            nextSeq: seq + 1,
            items: [
              ...baseItems,
              {
                seq,
                cardId: input.cardId,
                kind: input.decision,
                ...(note ? { note } : {}),
                attempts: 0,
              },
            ],
          };
          yield* Ref.set(pending, nextQueue);
          yield* persistPending(nextQueue);
        }),
      );
      yield* syncOnce;
      return yield* status();
    });

  yield* forkParked(syncOnce.pipe(Effect.repeat(Schedule.spaced(SYNC_EVERY)), Effect.asVoid));
  yield* forkParked(
    Stream.runForEach(Stream.debounce(board.subscribe(), Duration.seconds(2)), () => syncOnce).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Board sync: board stream stopped", { cause }),
      ),
    ),
  );

  return AlsteadBoardSync.of({ status, configure, clear, decide });
});

export const layer = Layer.effect(AlsteadBoardSync, make);
