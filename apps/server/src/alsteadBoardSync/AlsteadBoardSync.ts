import {
  AlsteadBoardSyncError,
  type AlsteadBoardSyncConfigureInput,
  type AlsteadBoardSyncDecideInput,
  type AlsteadBoardSyncStatus,
} from "@t3tools/contracts";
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
>()("t3/alsteadBoardSync/AlsteadBoardSync") {}

const SECRET_NAME = "alstead-board-sync";
const SYNC_EVERY = Duration.seconds(30);
const SYNC_TIMEOUT = Duration.seconds(20);

const StoredConfig = Schema.Struct({
  alsteadUrl: Schema.String,
  computer: Schema.String,
  key: Schema.String,
});
type StoredConfig = typeof StoredConfig.Type;
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(StoredConfig));
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(StoredConfig));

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
  const pending = yield* Ref.make<ReadonlyArray<PendingDecision>>([]);
  const gate = yield* Semaphore.make(1);

  const readConfig = secrets.get(SECRET_NAME).pipe(
    Effect.map((bytes) =>
      Option.flatMap(bytes, (value) => decodeConfig(new TextDecoder().decode(value))),
    ),
    Effect.mapError((cause) => syncError("Couldn't read the Board sync settings.", cause)),
  );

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
      const config = yield* readConfig;
      if (Option.isNone(config)) return;
      const snapshot = yield* board.snapshot();
      const decisions = yield* Ref.get(pending);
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
                decisions,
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
      // Answers we sent are done with, whether they applied or not; a failure shows below.
      const sentIds = new Set(decisions.map((d) => d.cardId));
      yield* Ref.update(pending, (all) => all.filter((d) => !sentIds.has(d.cardId)));
      for (const review of reviewsToApply(snapshot, reply.decisions)) {
        yield* board.reviewCard(review).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Board sync: couldn't apply an answer from Alstead Online", {
              cardId: review.id,
              cause,
            }),
          ),
        );
      }
      const refused = reply.applied.find((a) => !a.ok);
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.set(state, {
        lastSyncAt: now,
        lastError: refused
          ? `An answer on an Alstead Online card didn't go through (${refused.error ?? "refused"}).`
          : null,
        alsteadCards: reply.alsteadCards,
      });
    }).pipe(
      Effect.catch((error) =>
        Ref.update(state, (current) => ({
          ...current,
          lastError:
            error._tag === "AlsteadBoardSyncError"
              ? error.message
              : "Couldn't read this computer's Board.",
        })),
      ),
    ),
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
      yield* secrets
        .set(SECRET_NAME, new TextEncoder().encode(encodeConfig(value)))
        .pipe(
          Effect.mapError((cause) => syncError("Couldn't save the Board sync settings.", cause)),
        );
      yield* Ref.set(state, EMPTY);
      yield* syncOnce;
      return yield* status();
    });

  const clear = () =>
    Effect.gen(function* () {
      yield* secrets
        .remove(SECRET_NAME)
        .pipe(Effect.mapError((cause) => syncError("Couldn't turn Board sync off.", cause)));
      yield* Ref.set(state, EMPTY);
      yield* Ref.set(pending, []);
      return yield* status();
    });

  const decide = (input: AlsteadBoardSyncDecideInput) =>
    Effect.gen(function* () {
      if (input.decision === "send_back" && !input.note?.trim()) {
        return yield* syncError("Say what should change before sending it back.");
      }
      yield* Ref.update(pending, (all) => [
        ...all.filter((d) => d.cardId !== input.cardId),
        {
          cardId: input.cardId,
          kind: input.decision,
          ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        },
      ]);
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
