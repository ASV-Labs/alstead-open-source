/**
 * InferenceModelPull — downloads a model into an Ollama server on this computer, for "Use a local
 * model" when Ollama runs but has nothing that fits yet.
 *
 * Only Ollama on this computer's loopback is asked, at the loopback addresses themselves, as
 * InferenceDiscovery asks them: `localhost` means 127.0.0.1 and no other host is accepted. The
 * server must answer `/api/tags` as Ollama before anything is pulled. The pull is Ollama's own
 * `POST /api/pull`, with no API key and redirects refused; its NDJSON progress is summed over the
 * model's parts and passed on only when the step or the whole percent changes, so a fast download
 * cannot flood the WebSocket. Ending the stream (the client cancelling or leaving) aborts the
 * request, which stops Ollama's download; Ollama keeps the finished parts for a later pull.
 *
 * @module inference/InferenceModelPull
 */
import {
  InferenceModelPullError,
  type InferenceModelPullInput,
  type InferenceModelPullProgress,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { isOllamaTags, jsonOf, LIST_MAX_BYTES, probeRequest } from "./InferenceServerRegistry.ts";

export class InferenceModelPull extends Context.Service<
  InferenceModelPull,
  {
    readonly pull: (
      input: InferenceModelPullInput,
    ) => Stream.Stream<InferenceModelPullProgress, InferenceModelPullError>;
  }
>()("@alstead/server/inference/InferenceModelPull") {}

const TAGS_TIMEOUT = Duration.seconds(3);
/** Ollama reports progress several times a second while downloading; silence this long means it stalled. */
const IDLE_TIMEOUT = Duration.minutes(2);
const ERROR_BODY_MAX_BYTES = 16 * 1024;

const pullError = (detail: string) => new InferenceModelPullError({ detail });

/** The loopback origin `baseUrl` names, or undefined when it names any other host. */
export function loopbackOrigin(baseUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || url.username !== "" || url.password !== "") return undefined;
  const host = url.hostname.toLowerCase();
  const address =
    host === "127.0.0.1" || host === "localhost" ? "127.0.0.1" : host === "[::1]" ? "[::1]" : null;
  return address === null ? undefined : `http://${address}:${url.port === "" ? 80 : url.port}`;
}

const PullLine = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.optional(Schema.String),
    digest: Schema.optional(Schema.String),
    total: Schema.optional(Schema.Number),
    completed: Schema.optional(Schema.Number),
    error: Schema.optional(Schema.String),
  }),
);
const decodePullLine = Schema.decodeUnknownOption(PullLine);

interface PullState {
  /** Bytes per part (by digest) as Ollama last reported them. */
  readonly parts: ReadonlyMap<string, { readonly total: number; readonly completed: number }>;
  /** The last event passed on, to drop repeats. */
  readonly sent: { readonly status: string; readonly percent: number | undefined } | undefined;
  readonly done: boolean;
  readonly error: string | undefined;
}

const INITIAL_PULL_STATE: PullState = {
  parts: new Map(),
  sent: undefined,
  done: false,
  error: undefined,
};

const wholeBytes = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;

/**
 * Folds one line of Ollama's pull progress into the state, returning the event to pass on, if
 * any. A line that isn't progress is ignored; `{"error": …}` and `success` end the pull.
 */
function foldPullLine(
  state: PullState,
  line: string,
): readonly [PullState, InferenceModelPullProgress | undefined] {
  if (line.trim() === "") return [state, undefined];
  const decoded = decodePullLine(line);
  if (decoded._tag === "None") return [state, undefined];
  const { status, digest, total, completed, error } = decoded.value;
  if (error !== undefined) return [{ ...state, error }, undefined];
  if (status === undefined) return [state, undefined];
  const parts = new Map(state.parts);
  const partTotal = wholeBytes(total);
  if (digest !== undefined && partTotal !== undefined && partTotal > 0) {
    parts.set(digest, {
      total: partTotal,
      completed: Math.min(partTotal, wholeBytes(completed) ?? 0),
    });
  }
  let totalBytes = 0;
  let completedBytes = 0;
  for (const part of parts.values()) {
    totalBytes += part.total;
    completedBytes += part.completed;
  }
  const done = status === "success";
  const percent = totalBytes > 0 ? Math.floor((completedBytes / totalBytes) * 100) : undefined;
  const next = { ...state, parts, done };
  if (!done && state.sent?.status === status && state.sent.percent === percent) {
    return [next, undefined];
  }
  return [
    { ...next, sent: { status, percent } },
    {
      status,
      ...(totalBytes > 0 ? { completedBytes, totalBytes } : {}),
      ...(done ? { done: true } : {}),
    },
  ];
}

/** A progress event to pass on, or the end: undefined for success, else why it failed. */
type PullStep =
  | { readonly progress: InferenceModelPullProgress }
  | { readonly end: string | undefined };

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;

  const pull = (input: InferenceModelPullInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const origin = loopbackOrigin(input.baseUrl);
        if (origin === undefined) {
          return yield* pullError(
            "Models can only be downloaded into a model server on this computer.",
          );
        }
        const tags = jsonOf(
          yield* probeRequest(
            client,
            HttpClientRequest.get(`${origin}/api/tags`),
            "",
            TAGS_TIMEOUT,
            LIST_MAX_BYTES,
          ),
        );
        if (!isOllamaTags(tags)) {
          return yield* pullError(`The model server at ${origin} did not answer as Ollama.`);
        }
        const response = yield* client
          .execute(
            HttpClientRequest.post(`${origin}/api/pull`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ model: input.model, stream: true }),
            ),
          )
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.mapError(() => pullError(`Could not reach Ollama at ${origin}.`)),
          );
        if (response.status < 200 || response.status >= 300) {
          const body = yield* response.text.pipe(
            Effect.map((text) => text.slice(0, ERROR_BODY_MAX_BYTES)),
            Effect.orElseSucceed(() => ""),
          );
          const detail =
            foldPullLine(INITIAL_PULL_STATE, body)[0].error ??
            `Ollama answered ${response.status}.`;
          return yield* pullError(detail);
        }
        return response.stream.pipe(
          Stream.mapError(() => pullError("The download stopped: Ollama closed the connection.")),
          Stream.decodeText,
          Stream.splitLines,
          Stream.timeoutOrElse({
            duration: IDLE_TIMEOUT,
            orElse: () => Stream.fail(pullError("The download stopped: Ollama stopped answering.")),
          }),
          Stream.mapAccum(
            () => INITIAL_PULL_STATE,
            (state, line): readonly [PullState, ReadonlyArray<PullStep>] => {
              if (state.done || state.error !== undefined) return [state, []];
              const [next, event] = foldPullLine(state, line);
              const steps: Array<PullStep> = event === undefined ? [] : [{ progress: event }];
              if (next.error !== undefined) steps.push({ end: next.error });
              else if (next.done) steps.push({ end: undefined });
              return [next, steps];
            },
            {
              onHalt: (state) =>
                state.done || state.error !== undefined
                  ? []
                  : [{ end: "The download stopped before it finished." }],
            },
          ),
          Stream.takeUntil((step) => "end" in step),
          Stream.flatMap((step) =>
            "progress" in step
              ? Stream.make(step.progress)
              : step.end === undefined
                ? Stream.empty
                : Stream.fail(pullError(step.end)),
          ),
        );
      }),
    );

  return InferenceModelPull.of({ pull });
});

export const layer = Layer.effect(InferenceModelPull, make);
