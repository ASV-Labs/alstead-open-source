import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  makeCloudCliOAuthConfig,
  makeRelayUrlConfig,
  releaseSourceUsable,
  resolveReleaseSource,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("signs the CLI in with Alstead using the narrow Connect scope", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      alsteadAuthUrlFallback: "",
      alsteadCliClientIdFallback: "",
    }).pipe(
      provideEnv({
        T3CODE_ALSTEAD_AUTH_URL: "https://alstead.example.test/",
        T3CODE_ALSTEAD_CLI_CLIENT_ID: "alstead-cli",
      }),
    );
    assert.deepEqual(config, {
      authorizationEndpoint: "https://alstead.example.test/connect/authorize",
      tokenEndpoint: "https://alstead.example.test/api/connect/token",
      deviceAuthorizationEndpoint: "https://alstead.example.test/api/connect/device",
      clientId: "alstead-cli",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["connect"],
    });
  }),
);

it.effect("uses the Alstead settings the build was configured with", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      alsteadAuthUrlFallback: "https://embedded.alstead.example.test",
      alsteadCliClientIdFallback: "embedded-cli",
    }).pipe(provideEnv({}));
    assert.equal(config.tokenEndpoint, "https://embedded.alstead.example.test/api/connect/token");
    assert.equal(config.clientId, "embedded-cli");
  }),
);

it.effect("prefers runtime Alstead settings over the ones the build was configured with", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      alsteadAuthUrlFallback: "https://embedded.alstead.example.test",
      alsteadCliClientIdFallback: "embedded-cli",
    }).pipe(
      provideEnv({
        T3CODE_ALSTEAD_AUTH_URL: "https://runtime.alstead.example.test",
        T3CODE_ALSTEAD_CLI_CLIENT_ID: "runtime-cli",
      }),
    );
    assert.equal(
      config.authorizationEndpoint,
      "https://runtime.alstead.example.test/connect/authorize",
    );
    assert.equal(config.clientId, "runtime-cli");
  }),
);

it.effect("has no CLI sign-in when neither the build nor the environment configures Alstead", () =>
  Effect.gen(function* () {
    for (const env of [{}, { T3CODE_ALSTEAD_AUTH_URL: "https://alstead.example.test" }]) {
      const result = yield* makeCloudCliOAuthConfig({
        alsteadAuthUrlFallback: "",
        alsteadCliClientIdFallback: "",
      }).pipe(provideEnv(env), Effect.result);
      assert.isTrue(Result.isFailure(result));
    }
  }),
);

it.effect("accepts an HTTP loopback Alstead origin for development", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      alsteadAuthUrlFallback: "",
      alsteadCliClientIdFallback: "",
    }).pipe(
      provideEnv({
        T3CODE_ALSTEAD_AUTH_URL: "http://localhost:5733",
        T3CODE_ALSTEAD_CLI_CLIENT_ID: "alstead-cli",
      }),
    );
    assert.equal(config.tokenEndpoint, "http://localhost:5733/api/connect/token");
  }),
);

it.effect("rejects malformed or insecure Alstead origins", () =>
  Effect.gen(function* () {
    for (const value of [
      "alstead.example.test",
      "http://alstead.example.test",
      "https://alstead.example.test/nested",
      "https://alstead.example.test?alias=true",
    ]) {
      const result = yield* makeCloudCliOAuthConfig({
        alsteadAuthUrlFallback: "",
        alsteadCliClientIdFallback: "",
      }).pipe(
        provideEnv({ T3CODE_ALSTEAD_AUTH_URL: value, T3CODE_ALSTEAD_CLI_CLIENT_ID: "alstead-cli" }),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result), value);
    }
  }),
);

it.effect("uses the statically injected relay URL when no runtime override exists", () =>
  Effect.gen(function* () {
    const relayUrl = yield* makeRelayUrlConfig("https://embedded.example.test///").pipe(
      provideEnv({}),
    );

    assert.equal(relayUrl, "https://embedded.example.test");
  }),
);

it.effect("prefers a runtime relay URL override over the statically injected value", () =>
  Effect.gen(function* () {
    const relayUrl = yield* makeRelayUrlConfig("https://embedded.example.test").pipe(
      provideEnv({ T3CODE_RELAY_URL: "https://runtime.example.test///" }),
    );

    assert.equal(relayUrl, "https://runtime.example.test");
  }),
);

it.effect("requires a relay URL when the server bundle has no injected value", () =>
  makeRelayUrlConfig("").pipe(provideEnv({}), Effect.flip),
);

it.effect("rejects an insecure runtime relay URL override", () =>
  makeRelayUrlConfig("https://embedded.example.test").pipe(
    provideEnv({ T3CODE_RELAY_URL: "http://runtime.example.test" }),
    Effect.flip,
  ),
);

it.effect("rejects an injected relay URL with a non-origin path", () =>
  makeRelayUrlConfig("https://embedded.example.test/path").pipe(provideEnv({}), Effect.flip),
);

it("downloads runtimes from the run-time release source, else the baked one, else none", () => {
  const key = "MCowBQYDK2VwAyEAW6XjkJbfSPsbI8IZqu9v8t3BVlWsvzJyLub8v6I1nXU=";
  const otherKey = "MCowBQYDK2VwAyEAG5lnAiI42X11AUmBVEn/SThmA5Su2NJU2PciN0bhI2Q=";
  const baked = {
    baseUrl: "https://alstead.asv-labs.com/workshop-runtime",
    signingPublicKeys: key,
  };
  assert.deepEqual(resolveReleaseSource({ baseUrl: " https://mirror.example/t3/ " }, baked), {
    baseUrl: "https://mirror.example/t3",
    signingPublicKeys: key,
    requireSignature: true,
  });
  assert.deepEqual(resolveReleaseSource({}, baked), { ...baked, requireSignature: true });
  assert.deepEqual(resolveReleaseSource({ baseUrl: "  " }, baked), {
    ...baked,
    requireSignature: true,
  });
  // A run-time key replaces the baked one.
  assert.deepEqual(resolveReleaseSource({ signingPublicKeys: ` ${otherKey} ` }, baked), {
    baseUrl: baked.baseUrl,
    signingPublicKeys: otherKey,
    requireSignature: true,
  });
  // Source builds bake nothing, so nothing is downloaded without an explicit source.
  assert.isUndefined(resolveReleaseSource({}, { baseUrl: "", signingPublicKeys: "" }));
  assert.isUndefined(resolveReleaseSource({}));
});

it("accepts only an https run-time release source", () => {
  const baked = { baseUrl: "https://alstead.asv-labs.com/workshop-runtime", signingPublicKeys: "" };
  for (const value of [
    "http://mirror.example/t3",
    "https://user:pw@mirror.example/t3",
    "https://mirror.example/t3?token=1",
    "mirror.example/t3",
  ]) {
    // Never the baked source instead: the user asked for a different one.
    assert.isUndefined(resolveReleaseSource({ baseUrl: value }, baked));
  }
});

it("refuses the baked source without a baked key, but honours an explicit unsigned override", () => {
  const unsignedBuild = {
    baseUrl: "https://alstead.asv-labs.com/workshop-runtime",
    signingPublicKeys: "",
  };
  const baked = resolveReleaseSource({}, unsignedBuild);
  assert.deepEqual(baked, { ...unsignedBuild, requireSignature: true });
  assert.isFalse(releaseSourceUsable(baked));
  // Setting a source with no key anywhere is the user's choice to trust that server's sums.
  const explicit = resolveReleaseSource({ baseUrl: "https://mirror.example/t3" }, unsignedBuild);
  assert.deepEqual(explicit, {
    baseUrl: "https://mirror.example/t3",
    signingPublicKeys: "",
    requireSignature: false,
  });
  assert.isTrue(releaseSourceUsable(explicit));
  // A key that is set but malformed verifies nothing, so it never turns signing off.
  const malformed = resolveReleaseSource(
    { baseUrl: "https://mirror.example/t3", signingPublicKeys: "not-a-key" },
    unsignedBuild,
  );
  assert.deepEqual(malformed, {
    baseUrl: "https://mirror.example/t3",
    signingPublicKeys: "",
    requireSignature: true,
  });
  assert.isFalse(releaseSourceUsable(malformed));
});
