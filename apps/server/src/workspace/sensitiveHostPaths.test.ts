import * as HostProcess from "@alstead/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeSensitiveHostPathChecker } from "./sensitiveHostPaths.ts";

it.effect(
  "denies macOS Application Support dirs for haven/Alstead Workshop and sqlite .bak backups",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const checker = makeSensitiveHostPathChecker({
        path,
        serverConfigOption: Option.none(),
      });
      const home = "/fake-home";

      const denied = [
        `${home}/Library/Application Support/haven`,
        `${home}/Library/Application Support/haven/statev2.sqlite`,
        `${home}/Library/Application Support/Alstead Workshop`,
        `${home}/Library/Application Support/Alstead Workshop/statev2.sqlite`,
        `${home}/.alstead/userdata/statev2.sqlite.bak`,
        `${home}/.alstead/userdata/statev2.sqlite.bak.1`,
        `${home}/.alstead/userdata/statev2.sqlite-bak`,
        `${home}/.haven/userdata/statev2.sqlite.bak`,
        `${home}/library/application support/haven/statev2.sqlite`,
      ];

      for (const candidate of denied) {
        assert.isTrue(
          yield* checker.isSensitiveHostPath(candidate),
          `expected ${candidate} to be denied`,
        );
      }

      assert.isFalse(yield* checker.isSensitiveHostPath(`${home}/projects/demo/README.md`));
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/fake-home"),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provide(Path.layer),
    ),
);
