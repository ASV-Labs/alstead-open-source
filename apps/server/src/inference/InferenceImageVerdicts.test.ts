import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as InferenceImageVerdicts from "./InferenceImageVerdicts.ts";

const layer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "inference-image-verdicts-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const open = Effect.gen(function* () {
  const verdicts = yield* Layer.build(InferenceImageVerdicts.layer);
  return yield* Effect.provideContext(
    Effect.service(InferenceImageVerdicts.InferenceImageVerdicts),
    verdicts,
  );
});

describe("InferenceImageVerdicts", () => {
  it.effect("keeps a verdict per address and model across restarts", () =>
    Effect.gen(function* () {
      const first = yield* open.pipe(Effect.scoped);
      yield* Effect.all(
        [
          first.record("http://rtx:8888/v1", "glm", true),
          first.record("http://rtx:8888/v1", "tiny", false),
          first.record("http://other:8888/v1", "glm", false),
        ],
        { concurrency: "unbounded" },
      );

      const second = yield* open.pipe(Effect.scoped);
      const rtx = yield* second.forAddress("http://rtx:8888/v1");
      expect(rtx("glm")).toMatchObject({ supported: true, source: "checked" });
      expect(rtx("tiny")?.supported).toBe(false);
      expect(rtx("unchecked")).toBeUndefined();
      expect((yield* second.forAddress("http://other:8888/v1"))("glm")?.supported).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts empty when the saved file cannot be read", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(config.providerStatusCacheDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(config.providerStatusCacheDir, "inference-image-checks.json"),
        "{ not json",
      );
      const verdicts = yield* open.pipe(Effect.scoped);
      expect((yield* verdicts.forAddress("http://rtx:8888/v1"))("glm")).toBeUndefined();
    }).pipe(Effect.provide(layer)),
  );
});
