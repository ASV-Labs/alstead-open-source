import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as BitbucketApi from "./BitbucketApi.ts";

function makeTestHost(settings = DEFAULT_SERVER_SETTINGS) {
  return Layer.mergeAll(
    FileSystem.layerNoop({}),
    Layer.succeed(SourceControlHost.SourceControlHost, {
      settings: {
        get: Effect.succeed(settings),
        changes: Stream.empty,
      } as never,
      git: {
        remotes: () => Effect.die("unused"),
        readConfigValue: () => Effect.die("unused"),
        resolvePrimaryRemoteName: () => Effect.die("unused"),
        ensureRemote: () => Effect.die("unused"),
        fetchPullRequestRef: () => Effect.die("unused"),
        checkoutRef: () => Effect.die("unused"),
      } as never,
      process: {} as never,
    }),
  );
}

describe("BitbucketApi.probeAuth", () => {
  it.effect(
    "returns unauthenticated immediately with zero outbound HTTP calls when no credentials are configured",
    () =>
      Effect.gen(function* () {
        let httpCalls = 0;
        const api = yield* BitbucketApi.make.pipe(
          Effect.provide(makeTestHost(DEFAULT_SERVER_SETTINGS)),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => {
              httpCalls += 1;
              return Effect.die(
                "Unexpected outbound HTTP call to Bitbucket during zero-egress boot",
              );
            }),
          ),
        );

        const auth = yield* api.probeAuth;
        expect(auth.status).toBe("unauthenticated");
        expect(Option.getOrNull(auth.host)).toBe("bitbucket.org");
        expect(httpCalls).toBe(0);
      }),
  );

  it.effect("contacts /user when a Bitbucket access token is configured", () =>
    Effect.gen(function* () {
      const requestedUrls: string[] = [];
      const settingsWithToken = {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlHosts: {
          bitbucket: {
            accessToken: "bb-test-access-token",
          },
        },
      };
      const api = yield* BitbucketApi.make.pipe(
        Effect.provide(makeTestHost(settingsWithToken)),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requestedUrls.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ username: "charles-bb", display_name: "Charles" }),
              ),
            );
          }),
        ),
      );

      const auth = yield* api.probeAuth;
      expect(auth.status).toBe("authenticated");
      expect(Option.getOrNull(auth.account)).toBe("charles-bb");
      expect(requestedUrls).toEqual(["https://api.bitbucket.org/2.0/user"]);
    }),
  );
});
