// @effect-diagnostics nodeBuiltinImport:off - The check runs against real loopback HTTP stubs of model servers.
import * as NodeHttp from "node:http";

import { describe, expect, it } from "@effect/vitest";
import {
  type InferenceServerConfig,
  InferenceServerId,
  type InferenceServerSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as InferenceAdmission from "./InferenceAdmission.ts";
import * as InferenceImageChecks from "./InferenceImageChecks.ts";
import * as InferenceImageVerdicts from "./InferenceImageVerdicts.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";

const rtx = InferenceServerId.make("rtx");
const MODEL = "glm";
const KEY = "sk-local-secret";
const colourOfImage = new Map(
  InferenceImageChecks.COLOURS.map((colour) => [
    InferenceImageChecks.challengeImageUrl(colour),
    colour,
  ]),
);

interface Seen {
  readonly path: string;
  readonly authorization: string | undefined;
  /** The colour of the image in the request; undefined for the text-only control. */
  readonly colour: string | undefined;
}
type Reply = {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly text?: string;
};
const answer = (content: string, extra: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: { choices: [{ message: { content, ...extra }, finish_reason: "stop" }] },
});

const stubServer = (serve: (colour: string | undefined, path: string) => Reply) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly port: number; readonly seen: Array<Seen>; close: () => void }>(
          (resolve) => {
            const seen: Array<Seen> = [];
            const server = NodeHttp.createServer((incoming, response) => {
              let raw = "";
              incoming.on("data", (chunk) => (raw += String(chunk)));
              incoming.on("end", () => {
                const sent = raw === "" ? {} : JSON.parse(raw);
                const image = sent.messages?.[0]?.content?.find(
                  (part: { type: string }) => part.type === "image_url",
                )?.image_url?.url;
                const colour = image === undefined ? undefined : colourOfImage.get(image);
                const path = incoming.url ?? "/";
                seen.push({ path, authorization: incoming.headers.authorization, colour });
                const reply = serve(colour, path);
                response.writeHead(reply.status, {
                  "content-type": "application/json",
                  ...reply.headers,
                });
                response.end(reply.text ?? JSON.stringify(reply.body ?? {}));
              });
            });
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (address === null || typeof address === "string") throw new Error("no port");
              resolve({
                port: address.port,
                seen,
                close: () => {
                  server.closeAllConnections();
                  server.close();
                },
              });
            });
          },
        ),
    ),
    (server) => Effect.sync(server.close),
  );

/** Runs one check against `baseUrl`, returning the result and what the verdicts hold afterwards. */
const runCheck = (
  baseUrl: string,
  config: Partial<InferenceServerConfig> = {},
  snapshot: Partial<InferenceServerSnapshot> = {},
) => {
  const admitted: Array<{ serverId: string; purpose: string }> = [];
  return Effect.gen(function* () {
    const checks = yield* InferenceImageChecks.InferenceImageChecks;
    const verdicts = yield* InferenceImageVerdicts.InferenceImageVerdicts;
    const result = yield* checks.check({ serverId: rtx, model: MODEL });
    const address = InferenceServerRegistry.parseBaseUrl(baseUrl);
    const recorded = (yield* verdicts.forAddress("error" in address ? "" : address.display))(MODEL);
    return { result, recorded, admitted };
  }).pipe(
    Effect.provide(
      Layer.effect(InferenceImageChecks.InferenceImageChecks, InferenceImageChecks.make).pipe(
        Layer.provideMerge(InferenceImageVerdicts.layerMemory),
        Layer.provide([
          FetchHttpClient.layer,
          ServerSettings.layerTest({
            inferenceServers: { [rtx]: { baseUrl, apiKey: KEY, enabled: true, ...config } },
          }),
          Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
            current: Effect.succeed([
              {
                id: rtx,
                displayName: "rtx",
                baseUrl,
                enabled: true,
                status: "ready",
                checkedAt: null,
                models: [{ id: MODEL }],
                apiProtocols: ["chat-completions"],
                ...snapshot,
              },
            ]),
            refresh: () => Effect.succeed([]),
          }),
          Layer.mock(InferenceAdmission.InferenceAdmission)({
            admit: (ticket) => Effect.sync(() => void admitted.push(ticket)),
          }),
        ]),
      ),
    ),
  );
};

const checkAgainst = (serve: (colour: string | undefined, path: string) => Reply) =>
  Effect.gen(function* () {
    const server = yield* stubServer(serve);
    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    return { server, baseUrl, ...(yield* runCheck(baseUrl)) };
  });

describe("InferenceImageChecks", () => {
  it.effect("trusts a model that names every colour, and remembers it", () =>
    Effect.gen(function* () {
      // One answer in content, one only in reasoning; both settle on the last colour named.
      let asked = 0;
      const { result, recorded, admitted, server } = yield* checkAgainst((colour) =>
        asked++ % 2 === 0
          ? answer(`Not white, it is ${colour}`)
          : answer("", { reasoning_content: `Looks ${colour}.` }),
      );
      expect(result.outcome).toBe("supported");
      expect(recorded).toMatchObject({ supported: true, source: "checked" });
      // It queues like any generation, once, and the key goes only to the registered chat route.
      expect(admitted).toEqual([{ serverId: rtx, purpose: "interactive" }]);
      expect(server.seen).toHaveLength(4);
      for (const request of server.seen) {
        expect(request.path).toBe("/v1/chat/completions");
        expect(request.authorization).toBe(`Bearer ${KEY}`);
      }
      expect(new Set(server.seen.map((request) => request.colour)).size).toBe(4);
    }).pipe(Effect.scoped),
  );

  it.effect("calls a model text-only when it guesses or its server refuses only images", () =>
    Effect.gen(function* () {
      const guessing = yield* checkAgainst(() => answer("white"));
      expect(guessing.result.outcome).toBe("unsupported");
      expect(guessing.recorded?.supported).toBe(false);
      const refusing = yield* checkAgainst((colour) =>
        colour === undefined ? answer("blue") : { status: 400, body: { error: "no images" } },
      );
      expect(refusing.result.outcome).toBe("unsupported");
      expect(refusing.recorded?.supported).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("records nothing when the check cannot tell", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<(colour: string | undefined) => Reply> = [
        () => ({ status: 500, body: { error: "boom" } }),
        // A model that spent its answer reasoning has not answered.
        () => ({
          status: 200,
          body: {
            choices: [
              {
                message: { content: "", reasoning_content: "Hmm, let me" },
                finish_reason: "length",
              },
            ],
          },
        }),
        // A busy server is not refusing images, even when it then answers text.
        (colour) =>
          colour === undefined ? answer("blue") : { status: 503, body: { error: "busy" } },
        // Reasoning cut off mid-thought names colours it was only weighing.
        () => ({
          status: 200,
          body: {
            choices: [
              {
                message: { content: "", reasoning_content: "Is it red, or maybe purple" },
                finish_reason: "length",
              },
            ],
          },
        }),
        () => ({ status: 200, text: "not json" }),
      ];
      for (const serve of cases) {
        const unknown = yield* checkAgainst(serve);
        expect(unknown.result.outcome).toBe("unknown");
        expect(unknown.recorded).toBeUndefined();
      }
    }).pipe(Effect.scoped),
  );

  it.effect("does not follow a redirect with the key, nor read an oversized reply", () =>
    Effect.gen(function* () {
      const elsewhere = yield* stubServer(() => answer("red"));
      const redirecting = yield* checkAgainst(() => ({
        status: 307,
        headers: { location: `http://127.0.0.1:${elsewhere.port}/v1/chat/completions` },
      }));
      expect(redirecting.result.outcome).toBe("unknown");
      expect(elsewhere.seen).toEqual([]);

      const huge = yield* checkAgainst(() => ({ status: 200, text: "x".repeat(200 * 1024) }));
      expect(huge.result.outcome).toBe("unknown");
      expect(huge.recorded).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("sends nothing when the server is off, not ready, or cannot chat", () =>
    Effect.gen(function* () {
      const server = yield* stubServer(() => answer("red"));
      const baseUrl = `http://127.0.0.1:${server.port}/v1`;
      for (const attempt of [
        runCheck(baseUrl, { enabled: false }),
        runCheck(baseUrl, {}, { status: "unreachable" }),
        runCheck(baseUrl, {}, { apiProtocols: ["messages"] }),
        runCheck(baseUrl, {}, { models: [] }),
      ]) {
        const { result, admitted } = yield* attempt;
        expect(result.outcome).toBe("unknown");
        expect(admitted).toEqual([]);
      }
      expect(server.seen).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
