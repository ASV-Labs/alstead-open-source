import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveUserDataPath } from "./DesktopUserData.ts";

it.effect(
  "keeps Alstead Workshop's profile isolated on macOS, Linux, Windows, and in development",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alstead-profile-" });
      assert.equal(
        yield* resolveUserDataPath({
          appDataDirectory: directory,
          isDevelopment: false,
          platform: "darwin",
        }),
        path.join(directory, "haven"),
      );
      assert.equal(
        yield* resolveUserDataPath({
          appDataDirectory: directory,
          isDevelopment: false,
          platform: "win32",
        }),
        path.join(directory, "haven"),
      );
      assert.equal(
        yield* resolveUserDataPath({
          appDataDirectory: directory,
          isDevelopment: true,
          platform: "win32",
        }),
        path.join(directory, "haven-dev"),
      );
      assert.isFalse(yield* fs.exists(path.join(directory, "haven", "Local State")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
