import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/Haven.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/Haven.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("derives state paths and development identity inside Effect", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        {},
        {
          ALSTEAD_HOME: " /tmp/t3 ",
          ALSTEAD_COMMIT_HASH: " 0123456789abcdef ",
          ALSTEAD_PORT: "4949",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          ALSTEAD_DEV_REMOTE_SERVER_ENTRY_PATH: " /remote/server.mjs ",
          ALSTEAD_OTLP_TRACES_URL: " http://127.0.0.1:4318/v1/traces ",
          ALSTEAD_OTLP_METRICS_URL: " http://127.0.0.1:4318/v1/metrics ",
          ALSTEAD_OTLP_LOGS_URL: " http://127.0.0.1:4318/v1/logs ",
          ALSTEAD_OTLP_EXPORT_INTERVAL_MS: "2500",
          ALSTEAD_OTLP_HEADERS: "authorization=Basic%20abc%3D%3D,x-tenant=t3",
          ALSTEAD_OTLP_PROTOCOL: "http/protobuf",
        },
      );

      assert.equal(environment.isDevelopment, true);
      assert.equal(environment.appDataDirectory, "/Users/alice/Library/Application Support");
      assert.equal(environment.baseDir, "/tmp/t3");
      assert.equal(environment.stateDir, "/tmp/t3/userdata");
      assert.equal(environment.desktopSettingsPath, "/tmp/t3/userdata/desktop-settings.json");
      assert.equal(environment.clientSettingsPath, "/tmp/t3/userdata/client-settings.json");
      assert.equal(
        environment.savedEnvironmentRegistryPath,
        "/tmp/t3/userdata/saved-environments.json",
      );
      assert.equal(environment.serverSettingsPath, "/tmp/t3/userdata/settings.json");
      assert.equal(environment.logDir, "/tmp/t3/userdata/logs");
      assert.equal(environment.browserArtifactsDir, "/tmp/t3/userdata/browser-artifacts");
      assert.equal(environment.rootDir, "/repo");
      assert.equal(environment.appRoot, "/repo");
      assert.equal(environment.serverRoot, "/repo");
      assert.equal(environment.backendEntryPath, "/repo/apps/server/dist/bin.mjs");
      assert.equal(environment.backendCwd, "/repo");
      assert.equal(environment.appUserModelId, "com.asaltyvet.alstead.workshop.dev");
      assert.equal(environment.linuxWmClass, "haven-dev");
      assert.equal(
        environment.linuxDesktopEntryName,
        "com.asaltyvet.haven.Haven.Development.desktop",
      );
      assert.deepEqual(
        Option.map(environment.devServerUrl, (url) => url.href),
        Option.some("http://localhost:5173/"),
      );
      assert.deepEqual(environment.devRemoteT3ServerEntryPath, Option.some("/remote/server.mjs"));
      assert.deepEqual(environment.configuredBackendPort, Option.some(4949));
      assert.deepEqual(environment.commitHashOverride, Option.some("0123456789abcdef"));
      assert.deepEqual(environment.otlpTracesUrl, Option.some("http://127.0.0.1:4318/v1/traces"));
      assert.deepEqual(environment.otlpMetricsUrl, Option.some("http://127.0.0.1:4318/v1/metrics"));
      assert.deepEqual(environment.otlpLogsUrl, Option.some("http://127.0.0.1:4318/v1/logs"));
      assert.equal(environment.otlpExportIntervalMs, 2500);
      assert.deepEqual(
        environment.otlpHeaders,
        Option.some({
          authorization: "Basic abc==",
          "x-tenant": "t3",
        }),
      );
      assert.equal(environment.otlpProtocol, "http/protobuf");
    }),
  );

  it.effect("stores production state under userdata in an explicit home", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        {},
        {
          ALSTEAD_HOME: "/tmp/t3",
        },
      );

      assert.equal(environment.isDevelopment, false);
      assert.equal(environment.stateDir, "/tmp/t3/userdata");
      assert.equal(environment.logDir, "/tmp/t3/userdata/logs");
      assert.equal(environment.browserArtifactsDir, "/tmp/t3/userdata/browser-artifacts");
      assert.equal(environment.serverSettingsPath, "/tmp/t3/userdata/settings.json");
      assert.equal(environment.otlpProtocol, "http/json");
    }),
  );

  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("uses the stable desktop entry as the packaged Linux portal identity", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "linux",
        isPackaged: true,
        appPath: "/tmp/.mount_t3code/resources/app.asar",
        resourcesPath: "/tmp/.mount_t3code/resources",
      });

      assert.equal(environment.linuxDesktopEntryName, "com.asaltyvet.haven.Haven.desktop");
    }),
  );

  it.effect(
    "ignores VITE_DEV_SERVER_URL in packaged builds and rejects non-loopback dev URLs",
    () =>
      Effect.gen(function* () {
        const packaged = yield* makeEnvironment(
          { isPackaged: true },
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );
        assert.equal(packaged.isDevelopment, false);
        assert.deepEqual(packaged.devServerUrl, Option.none());

        const remoteDev = yield* makeEnvironment(
          { isPackaged: false },
          { VITE_DEV_SERVER_URL: "https://evil.example/app" },
        );
        assert.equal(remoteDev.isDevelopment, false);
        assert.deepEqual(remoteDev.devServerUrl, Option.none());
      }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.alstead/workshop/dev");
      assert.equal(production.stateDir, "/Users/alice/.alstead/workshop/userdata");
    }),
  );

  it.effect("keeps using an existing pre-rename ~/.haven as the home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-env-legacy-home-" });
      yield* fs.makeDirectory(`${home}/.haven`);

      const environment = yield* makeEnvironment({ homeDirectory: home });

      assert.equal(environment.baseDir, `${home}/.haven`);
      assert.equal(environment.stateDir, `${home}/.haven/userdata`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("prefers ALSTEAD_WORKSHOP_HOME over HAVEN_HOME and ALSTEAD_HOME", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        {},
        {
          ALSTEAD_WORKSHOP_HOME: " /data/workshop ",
          HAVEN_HOME: "/data/haven",
          ALSTEAD_HOME: "/data/t3",
        },
      );

      assert.equal(environment.baseDir, "/data/workshop");
      assert.equal(environment.stateDir, "/data/workshop/userdata");
    }),
  );

  it.effect("uses a configured app user model id override", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        {},
        {
          ALSTEAD_DESKTOP_APP_USER_MODEL_ID: " com.asaltyvet.haven.desktop.dev.local ",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
        },
      );

      assert.equal(environment.appUserModelId, "com.asaltyvet.haven.desktop.dev.local");
    }),
  );

  it.effect("badges a staging build on the display name and exposes the flag", () =>
    Effect.gen(function* () {
      const staging = yield* makeEnvironment({ isStagingBuild: true }, { ALSTEAD_HOME: "/tmp/t3" });
      assert.equal(staging.isStagingBuild, true);
      assert.equal(staging.displayName, "Alstead Workshop (staging)");

      const release = yield* makeEnvironment(
        { isStagingBuild: false },
        { ALSTEAD_HOME: "/tmp/t3" },
      );
      assert.equal(release.isStagingBuild, false);
      assert.equal(release.displayName, "Alstead Workshop");
    }),
  );

  it("appends the staging badge to every stage label", () => {
    assert.equal(
      DesktopEnvironment.resolveDesktopAppBranding({
        isDevelopment: false,
        appVersion: "1.1.7",
      }).displayName,
      "Alstead Workshop",
    );
    assert.equal(
      DesktopEnvironment.resolveDesktopAppBranding({
        isDevelopment: false,
        appVersion: "1.1.7",
        isStagingBuild: true,
      }).displayName,
      "Alstead Workshop (staging)",
    );
    assert.equal(
      DesktopEnvironment.resolveDesktopAppBranding({
        isDevelopment: false,
        appVersion: "1.1.7-nightly.20260101.1",
        isStagingBuild: true,
      }).displayName,
      "Alstead Workshop (Nightly) (staging)",
    );
  });

  it.effect("resolves picker defaults without nullish sentinels", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment();

      assert.deepEqual(environment.resolvePickFolderDefaultPath(null), Option.none());
      assert.deepEqual(
        environment.resolvePickFolderDefaultPath({ initialPath: " " }),
        Option.none(),
      );
      assert.deepEqual(
        environment.resolvePickFolderDefaultPath({ initialPath: "~" }),
        Option.some("/Users/alice"),
      );
      assert.deepEqual(
        environment.resolvePickFolderDefaultPath({ initialPath: "~/project" }),
        Option.some("/Users/alice/project"),
      );
    }),
  );
});
