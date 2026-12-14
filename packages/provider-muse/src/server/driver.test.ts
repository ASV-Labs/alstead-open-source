import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { MuseDriver } from "./driver.ts";

function makeLayer(settings = DEFAULT_SERVER_SETTINGS) {
  return TestProviderHost.layer({ runBackgroundWork: false, settings }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ProviderLatestVersions.layer),
    Layer.provideMerge(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("MuseDriver must not contact api.meta.ai when gated off")),
      ),
    ),
  );
}

const noSpawner = ChildProcessSpawner.make(() =>
  Effect.die("Disabled or uninstalled Muse must not spawn a process"),
);

it.layer(makeLayer({ ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false }))(
  "MuseDriver zero-egress maintenance gating",
  (it) => {
    it.effect(
      "does not contact api.meta.ai on resolveMaintenance({ fresh: true }) when enableProviderUpdateChecks is false",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-muse-driver-" });
          const binaryPath = path.join(tempDir, "muse");
          yield* fs.writeFileString(
            binaryPath,
            "#!/bin/bash\n# muse-code/launcher-2\n# MUSE_SYNC_UPDATE\n",
          );
          yield* fs.chmod(binaryPath, 0o755);

          const instance = yield* MuseDriver.create({
            instanceId: ProviderInstanceId.make("muse-zero-egress"),
            displayName: "Muse test",
            enabled: true,
            environment: [],
            config: { ...MuseDriver.defaultConfig(), binaryPath },
          });

          const capabilities = yield* instance.snapshot.resolveMaintenance({ fresh: true });
          expect(capabilities.latestVersion).toBeUndefined();
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner),
          Effect.scoped,
        ),
    );
  },
);

it.layer(makeLayer({ ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: true }))(
  "MuseDriver uninstalled/disabled gating",
  (it) => {
    it.effect(
      "does not contact api.meta.ai on resolveMaintenance({ fresh: true }) when disabled or uninstalled",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-muse-uninstalled-" });
          const missingBinary = path.join(tempDir, "missing-muse");

          const disabledInstance = yield* MuseDriver.create({
            instanceId: ProviderInstanceId.make("muse-disabled"),
            displayName: "Muse disabled",
            enabled: false,
            environment: [],
            config: { ...MuseDriver.defaultConfig(), binaryPath: missingBinary },
          });
          expect(
            (yield* disabledInstance.snapshot.resolveMaintenance({ fresh: true })).latestVersion,
          ).toBeUndefined();

          const uninstalledInstance = yield* MuseDriver.create({
            instanceId: ProviderInstanceId.make("muse-uninstalled"),
            displayName: "Muse uninstalled",
            enabled: true,
            environment: [],
            config: { ...MuseDriver.defaultConfig(), binaryPath: missingBinary },
          });
          expect(
            (yield* uninstalledInstance.snapshot.resolveMaintenance({ fresh: true })).latestVersion,
          ).toBeUndefined();
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner),
          Effect.scoped,
        ),
    );
  },
);
