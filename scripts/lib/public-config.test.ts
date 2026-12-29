// @effect-diagnostics nodeBuiltinImport:off - Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  loadRepoEnv,
  resolvePublicConfig,
  resolveRuntimeReleaseBuildConfig,
} from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("does not project cloud configuration for an unconfigured clone", () => {
    const env = loadRepoEnv({ baseEnv: {}, repoRoot: makeTemporaryDirectory() });

    expect(env.VITE_ALSTEAD_AUTH_URL).toBeUndefined();
    expect(env.VITE_ALSTEAD_CLIENT_ID).toBeUndefined();
    expect(env.VITE_ALSTEAD_PHONE_APP_URL).toBeUndefined();
    expect(env.ALSTEAD_RELAY_URL).toBeUndefined();
    expect(env.VITE_ALSTEAD_RELAY_URL).toBeUndefined();
    expect(env.ALSTEAD_MOBILE_OTLP_TRACES_URL).toBeUndefined();
    expect(env.ALSTEAD_MOBILE_OTLP_TRACES_DATASET).toBeUndefined();
    expect(env.ALSTEAD_MOBILE_OTLP_TRACES_TOKEN).toBeUndefined();
    expect(env.EXPO_PUBLIC_OTLP_TRACES_URL).toBeUndefined();
    expect(env.EXPO_PUBLIC_OTLP_TRACES_DATASET).toBeUndefined();
    expect(env.EXPO_PUBLIC_OTLP_TRACES_TOKEN).toBeUndefined();
    expect(env.ALSTEAD_RELAY_CLIENT_OTLP_TRACES_URL).toBeUndefined();
    expect(env.ALSTEAD_RELAY_CLIENT_OTLP_TRACES_DATASET).toBeUndefined();
    expect(env.ALSTEAD_RELAY_CLIENT_OTLP_TRACES_TOKEN).toBeUndefined();
    expect(env.VITE_RELAY_OTLP_TRACES_URL).toBeUndefined();
    expect(env.VITE_RELAY_OTLP_TRACES_DATASET).toBeUndefined();
    expect(env.VITE_RELAY_OTLP_TRACES_TOKEN).toBeUndefined();
  });

  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "ALSTEAD_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "ALSTEAD_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).ALSTEAD_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          ALSTEAD_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      ALSTEAD_RELAY_URL: "https://ci.example.test",
      VITE_ALSTEAD_RELAY_URL: "https://ci.example.test",
    });
  });

  it("projects Sign in with Alstead to the web build only when it is configured", () => {
    const env = loadRepoEnv({
      baseEnv: {
        ALSTEAD_AUTH_URL: "https://alstead.example.test",
        ALSTEAD_WEB_CLIENT_ID: "workshop-web",
      },
      repoRoot: makeTemporaryDirectory(),
    });

    expect(env.VITE_ALSTEAD_AUTH_URL).toBe("https://alstead.example.test");
    expect(env.VITE_ALSTEAD_CLIENT_ID).toBe("workshop-web");
  });

  it("projects the phone app link to the web build only when it is configured", () => {
    const env = loadRepoEnv({
      baseEnv: { ALSTEAD_PHONE_APP_URL: "https://alstead.example.test/workshop/phone" },
      repoRoot: makeTemporaryDirectory(),
    });

    expect(env.VITE_ALSTEAD_PHONE_APP_URL).toBe("https://alstead.example.test/workshop/phone");
  });

  it("accepts the legacy relay alias as a root override", () => {
    expect(resolvePublicConfig({ VITE_ALSTEAD_RELAY_URL: "https://legacy.example.test" })).toEqual({
      relayUrl: "https://legacy.example.test",
      phoneAppUrl: undefined,
    });
  });

  it("never passes hosted trace-export settings to a build", () => {
    const env = loadRepoEnv({
      baseEnv: {
        ALSTEAD_RELAY_URL: "https://relay.example.test",
        ALSTEAD_RELAY_CLIENT_OTLP_TRACES_TOKEN: "relay-client-token",
        ALSTEAD_MOBILE_OTLP_TRACES_TOKEN: "mobile-token",
        EXPO_PUBLIC_OTLP_TRACES_URL: "https://api.axiom.co/v1/traces",
        VITE_RELAY_OTLP_TRACES_TOKEN: "web-token",
      },
      repoRoot: makeTemporaryDirectory(),
    });
    expect(env).toEqual({
      ALSTEAD_RELAY_URL: "https://relay.example.test",
      VITE_ALSTEAD_RELAY_URL: "https://relay.example.test",
    });
  });
});

describe("resolveRuntimeReleaseBuildConfig", () => {
  const sums = `${"a".repeat(64)}  alstead-1.1.11-linux-x64.tar.gz\n`;
  const signingKey = "MCowBQYDK2VwAyEAW6XjkJbfSPsbI8IZqu9v8t3BVlWsvzJyLub8v6I1nXU=";
  const nextSigningKey = "MCowBQYDK2VwAyEAG5lnAiI42X11AUmBVEn/SThmA5Su2NJU2PciN0bhI2Q=";

  it("bakes nothing into a source build", () => {
    const nothing = { baseUrl: "", sha256sums: "", signingPublicKey: "" };
    expect(resolveRuntimeReleaseBuildConfig({})).toEqual(nothing);
    // Sums or a key without a source are ignored rather than half-configuring a build.
    expect(
      resolveRuntimeReleaseBuildConfig({
        ALSTEAD_RELEASE_SHA256SUMS_FILE: "/missing",
        ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY: signingKey,
      }),
    ).toEqual(nothing);
  });

  it("bakes the https source, the release's checksums and its signing key", () => {
    const directory = makeTemporaryDirectory();
    const file = NodePath.join(directory, "SHA256SUMS");
    NodeFS.writeFileSync(file, sums);
    expect(
      resolveRuntimeReleaseBuildConfig({
        ALSTEAD_RELEASE_BASE_URL: " https://alstead.asv-labs.com/workshop-runtime/ ",
        ALSTEAD_RELEASE_SHA256SUMS_FILE: file,
        ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY: ` ${signingKey}, ${nextSigningKey} `,
      }),
    ).toEqual({
      baseUrl: "https://alstead.asv-labs.com/workshop-runtime",
      sha256sums: sums,
      signingPublicKey: `${signingKey},${nextSigningKey}`,
    });
  });

  it("refuses a signing key that is not an Ed25519 public key", () => {
    for (const key of [
      "not-base64!",
      // An X25519 key: right length, wrong algorithm.
      "MCowBQYDK2VuAyEAW6XjkJbfSPsbI8IZqu9v8t3BVlWsvzJyLub8v6I1nXU=",
      `${signingKey},garbage`,
    ]) {
      expect(() =>
        resolveRuntimeReleaseBuildConfig({
          ALSTEAD_RELEASE_BASE_URL: "https://alstead.asv-labs.com/workshop-runtime/",
          ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY: key,
        }),
      ).toThrow(/ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY/);
    }
  });

  it("refuses a source that is not plain https and sums that list no archive", () => {
    for (const url of [
      "http://alstead.asv-labs.com/workshop-runtime/",
      "https://user:pw@alstead.asv-labs.com/workshop-runtime/",
      "https://alstead.asv-labs.com/workshop-runtime/?token=1",
      "alstead.asv-labs.com/workshop-runtime",
    ]) {
      expect(() => resolveRuntimeReleaseBuildConfig({ ALSTEAD_RELEASE_BASE_URL: url })).toThrow(
        /must be an https URL/,
      );
    }
    expect(() =>
      resolveRuntimeReleaseBuildConfig(
        {
          ALSTEAD_RELEASE_BASE_URL: "https://alstead.asv-labs.com/workshop-runtime/",
          ALSTEAD_RELEASE_SHA256SUMS_FILE: "/release/SHA256SUMS",
        },
        () => "nothing here\n",
      ),
    ).toThrow(/lists no alstead archive checksums/);
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
