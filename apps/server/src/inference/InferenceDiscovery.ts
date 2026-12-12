/**
 * InferenceDiscovery — model servers listening on this computer, for "Use a local model" and for
 * finding a registered server that stopped answering.
 *
 * Only loopback is searched: the well-known ports of Ollama, LM Studio, llama.cpp, vLLM and
 * SGLang, plus this computer's own listening sockets bound to loopback or every address. Requests
 * go to the loopback addresses themselves, never to a name a resolver could point elsewhere: each
 * candidate gets `GET /v1/models` at 127.0.0.1, or at [::1] when nothing listens there, through
 * the registry's bounded probe: no API key, no redirects, a byte cap and a short timeout. Only a
 * port whose answer is an OpenAI-format model list is asked more: Ollama's `/api/tags` when the
 * list does not name its engine, and for Ollama `/api/show` about each of the first few models,
 * for their sizes, windows and KV cache layout; and, when it lists a model, empty POSTs (which
 * cost no generation) to the protocols agents use. The whole search has a deadline; whatever answered by
 * then is returned.
 *
 * @module inference/InferenceDiscovery
 */
import * as NodeOS from "node:os";

import {
  type InferenceApiProtocol,
  type InferenceDiscoveredServer,
  type InferenceDiscoveryOptions,
  type InferenceDiscoveryResult,
  type InferenceServerId,
  type InferenceServerModel,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { HttpClient, HttpClientRequest } from "effect/http";

import { loopbackListeningPorts } from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import {
  isOllamaTags,
  jsonOf,
  LIST_MAX_BYTES,
  probeRequest,
  PROTOCOL_PATHS,
  readModelList,
  readOllamaShow,
  readOllamaTagSizes,
  servedProtocols,
} from "./InferenceServerRegistry.ts";
import { namesThisComputer } from "./thisComputer.ts";

export class InferenceDiscovery extends Context.Service<
  InferenceDiscovery,
  {
    /** Model servers answering on this computer's loopback. Never fails. */
    readonly discover: (
      options?: InferenceDiscoveryOptions,
    ) => Effect.Effect<InferenceDiscoveryResult>;
  }
>()("t3/inference/InferenceDiscovery") {}

/** Ollama, LM Studio, llama.cpp, vLLM, SGLang. */
const WELL_KNOWN_PORTS: ReadonlyArray<number> = [11434, 1234, 8080, 8000, 30000];
const PROBE_TIMEOUT = Duration.millis(1500);
const SEARCH_DEADLINE = Duration.seconds(8);
const LISTENERS_TIMEOUT = Duration.seconds(5);
const MAX_LISTENING_PORTS = 48;
const PROBE_CONCURRENCY = 16;
/** Ollama models asked about with `/api/show`, for their windows and KV cache layout. */
const MAX_OLLAMA_SHOWS = 16;
/** All of a server's `/api/show` calls together; what hasn't answered by then goes without. */
const SHOWS_BUDGET = Duration.seconds(2);
const SHOW_MAX_BYTES = 256 * 1024;
/** Ports this high are usually handed out by the OS to helpers, not chosen for a model server. */
const EPHEMERAL_PORT_FLOOR = 32768;
/** Pi and OpenCode speak chat completions; Codex speaks responses. */
const AGENT_PROTOCOLS: ReadonlySet<InferenceApiProtocol> = new Set([
  "chat-completions",
  "responses",
]);

/** IPv4 loopback first; IPv6 loopback only for a port nothing answers on over IPv4. */
const LOOPBACK_ADDRESSES = ["127.0.0.1", "[::1]"] as const;

/** The loopback base a registered address on this computer amounts to, for matching it to a find. */
export function thisComputerBase(baseUrl: string, hostname: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || !namesThisComputer(url.hostname, { hostname, addresses: [] })) {
    return undefined;
  }
  const port = url.port === "" ? 80 : Number(url.port);
  return `http://localhost:${port}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Ports to try: the well-known ones, then listening ports from 1024 up, chosen ports before
 * OS-assigned ones so a busy computer's helpers cannot crowd them out of the cap.
 */
export function candidatePorts(
  wellKnown: ReadonlyArray<number>,
  listening: ReadonlyArray<number>,
): ReadonlyArray<number> {
  const known = new Set(wellKnown);
  const rank = (port: number) => (port >= EPHEMERAL_PORT_FLOOR ? port + 65536 : port);
  const others = [...new Set(listening)]
    .filter((port) => port >= 1024 && port < 65536 && !known.has(port))
    .toSorted((left, right) => rank(left) - rank(right))
    .slice(0, MAX_LISTENING_PORTS);
  return [...known, ...others];
}

const portOf = (baseUrl: string) => Number(new URL(baseUrl).port) || 80;

/** Servers listing models first, then ones that need a key; well-known ports, then chosen, then OS-assigned. */
const rank = (server: InferenceDiscoveredServer, wellKnown: ReadonlySet<number>) => {
  const port = portOf(server.baseUrl);
  return (
    (server.models.length > 0 ? 0 : server.needsKey === true ? 8 : 4) +
    (wellKnown.has(port) ? 0 : port >= EPHEMERAL_PORT_FLOOR ? 2 : 1)
  );
};

/** @public `wellKnownPorts` is a parameter so tests do not find model servers the computer runs. */
export const makeWith = (options: {
  readonly wellKnownPorts: ReadonlyArray<number>;
  /**
   * Opt-in arbitrary listening port probing (up to 48 loopback ports).
   * Defaults to `false` so Workshop never silently probes unrelated local or Docker ports.
   */
  readonly scanArbitraryPorts?: boolean;
}) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const settingsService = yield* Settings.ServerSettingsService;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const fileSystem = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const wellKnown = new Set(options.wellKnownPorts);

    const listeningPorts = loopbackListeningPorts.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.timeoutOption(LISTENERS_TIMEOUT),
      Effect.map(Option.getOrNull),
    );

    const get = (url: string, maxBytes: number) =>
      probeRequest(client, HttpClientRequest.get(url), "", PROBE_TIMEOUT, maxBytes);

    const withOllamaFacts = Effect.fnUntraced(function* (
      origin: string,
      models: ReadonlyArray<InferenceServerModel>,
      tags: Parameters<typeof readOllamaTagSizes>[0],
    ) {
      const sizes = readOllamaTagSizes(tags);
      // Facts are extras: a slow Ollama costs the search at most SHOWS_BUDGET, and the server is
      // still listed with whatever answered.
      const shown = yield* Ref.make(new Map<string, ReturnType<typeof readOllamaShow>>());
      yield* Effect.forEach(
        models.slice(0, MAX_OLLAMA_SHOWS),
        (model) =>
          probeRequest(
            client,
            HttpClientRequest.post(`${origin}/api/show`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ model: model.id }),
            ),
            "",
            PROBE_TIMEOUT,
            SHOW_MAX_BYTES,
          ).pipe(
            Effect.flatMap((fetched) => {
              const { vision: _vision, ...facts } = readOllamaShow(jsonOf(fetched));
              return Ref.update(shown, (all) => new Map(all).set(model.id, facts));
            }),
          ),
        { concurrency: 4, discard: true },
      ).pipe(Effect.timeoutOption(SHOWS_BUDGET));
      const facts = yield* Ref.get(shown);
      return models.map((model): InferenceServerModel => ({
        ...facts.get(model.id),
        ...sizes.get(model.id),
        ...model,
      }));
    });

    const probe = Effect.fnUntraced(function* (port: number) {
      let origin = `http://${LOOPBACK_ADDRESSES[0]}:${port}`;
      let listed = yield* get(`${origin}/v1/models`, LIST_MAX_BYTES);
      // Refused over IPv4: a server bound to ::1 alone. A timeout says something listens there.
      if (listed._tag === "Unreachable" && !listed.timedOut) {
        origin = `http://${LOOPBACK_ADDRESSES[1]}:${port}`;
        listed = yield* get(`${origin}/v1/models`, LIST_MAX_BYTES);
      }
      if (listed._tag === "Unreachable") return undefined;
      const base = `${origin}/v1`;
      if (listed.status === 401 || listed.status === 403) {
        return { baseUrl: base, needsKey: true, models: [] } satisfies InferenceDiscoveredServer;
      }
      if (listed.status < 200 || listed.status >= 300 || listed.body === undefined) {
        return undefined;
      }
      const list = readModelList(listed.body);
      if (list === undefined) return undefined;
      const [protocols, tags] = yield* Effect.all(
        [
          // An empty list is a weak sign of a model server and there is no model to set up, so
          // nothing is POSTed to it.
          list.models.length === 0
            ? Effect.succeed([])
            : servedProtocols(client, base, "", {
                protocols: PROTOCOL_PATHS.filter(([protocol]) => AGENT_PROTOCOLS.has(protocol)),
                timeout: PROBE_TIMEOUT,
              }),
          list.engine === undefined
            ? get(`${origin}/api/tags`, LIST_MAX_BYTES).pipe(Effect.map(jsonOf))
            : Effect.undefined,
        ],
        { concurrency: "unbounded" },
      );
      const ollama = isOllamaTags(tags);
      const engine = ollama ? "Ollama" : list.engine;
      // Sizes and windows let the dialog say which models fit; nothing is generated to learn them.
      const models = ollama ? yield* withOllamaFacts(origin, list.models, tags) : list.models;
      return {
        baseUrl: base,
        models,
        ...(engine === undefined ? {} : { engine }),
        ...(protocols.length === 0 ? {} : { apiProtocols: protocols }),
      } satisfies InferenceDiscoveredServer;
    });

    const discover = Effect.fn("InferenceDiscovery.discover")(function* (
      callOptions?: InferenceDiscoveryOptions,
    ) {
      const scanArbitraryPorts =
        callOptions?.scanArbitraryPorts ?? options.scanArbitraryPorts ?? false;
      const listening = scanArbitraryPorts ? yield* listeningPorts : null;
      const settings = yield* settingsService.getSettings.pipe(Effect.option);
      const hostname = NodeOS.hostname();
      const registered = new Map<string, InferenceServerId>();
      if (Option.isSome(settings)) {
        for (const [id, config] of Object.entries(settings.value.inferenceServers)) {
          const base = thisComputerBase(config.baseUrl, hostname);
          if (base !== undefined && !registered.has(base)) {
            registered.set(base, id as InferenceServerId);
          }
        }
      }
      const found = yield* Ref.make<ReadonlyArray<InferenceDiscoveredServer>>([]);
      // A slow port cannot hold the answer back; whatever answered by the deadline is shown.
      yield* Effect.forEach(
        candidatePorts(options.wellKnownPorts, listening ?? []),
        (port) =>
          probe(port).pipe(
            Effect.flatMap((server) =>
              server === undefined ? Effect.void : Ref.update(found, (all) => [...all, server]),
            ),
          ),
        { concurrency: PROBE_CONCURRENCY, discard: true },
      ).pipe(Effect.timeoutOption(SEARCH_DEADLINE));
      const servers = (yield* Ref.get(found))
        .map((server) => {
          const key = thisComputerBase(server.baseUrl, hostname);
          const registeredServerId = key === undefined ? undefined : registered.get(key);
          return registeredServerId === undefined ? server : { ...server, registeredServerId };
        })
        .toSorted(
          (left, right) =>
            rank(left, wellKnown) - rank(right, wellKnown) ||
            portOf(left.baseUrl) - portOf(right.baseUrl),
        );
      return { servers, searchedListeningPorts: scanArbitraryPorts && listening !== null };
    });

    return InferenceDiscovery.of({ discover });
  });

export const layer = Layer.effect(
  InferenceDiscovery,
  makeWith({ wellKnownPorts: WELL_KNOWN_PORTS, scanArbitraryPorts: false }),
);
