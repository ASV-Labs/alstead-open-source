import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { importT3State } from "./importT3State.ts";

const seedT3Home = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const t3Home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-home-" });
  const userdata = path.join(t3Home, "userdata");
  yield* fs.makeDirectory(path.join(userdata, "secrets"), { recursive: true });
  const database = new NodeSqlite.DatabaseSync(path.join(userdata, "state.sqlite"));
  // WAL like T3 Code's own database, so an open that creates -wal/-shm shows up.
  database.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE threads (title TEXT); INSERT INTO threads VALUES ('kept');",
  );
  database.close();
  yield* fs.writeFileString(path.join(userdata, "settings.json"), '{"theme":"dark"}');
  yield* fs.writeFileString(path.join(userdata, "environment-id"), "t3-environment");
  yield* fs.writeFileString(path.join(userdata, "secrets", "server-signing-key.bin"), "secret");
  return { t3Home, userdata };
});

it.layer(NodeServices.layer)("import-t3-state", (it) => {
  it.effect("copies conversations and settings but never signing keys or identity", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { t3Home, userdata } = yield* seedT3Home;
      const havenHome = yield* fs.makeTempDirectoryScoped({ prefix: "haven-home-" });
      const before = yield* fs.readDirectory(userdata, { recursive: true });

      const result = yield* importT3State({ from: t3Home, to: havenHome });

      assert.deepEqual(result.copied, ["state.sqlite", "settings.json"]);
      const copied = new NodeSqlite.DatabaseSync(path.join(havenHome, "userdata", "state.sqlite"), {
        readOnly: true,
      });
      assert.deepEqual(copied.prepare("SELECT title FROM threads").all(), [{ title: "kept" }]);
      copied.close();
      assert.isFalse(yield* fs.exists(path.join(havenHome, "userdata", "secrets")));
      assert.isFalse(yield* fs.exists(path.join(havenHome, "userdata", "environment-id")));
      // The T3 Code home is untouched.
      assert.deepEqual(
        (yield* fs.readDirectory(userdata, { recursive: true })).sort(),
        before.sort(),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Haven home that already has data", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { t3Home } = yield* seedT3Home;
      const havenHome = yield* fs.makeTempDirectoryScoped({ prefix: "haven-home-" });
      yield* fs.makeDirectory(path.join(havenHome, "userdata"), { recursive: true });
      yield* fs.writeFileString(path.join(havenHome, "userdata", "statev2.sqlite"), "existing");

      const error = yield* importT3State({ from: t3Home, to: havenHome }).pipe(Effect.flip);
      assert.include(error.message, "already has data");
      assert.equal(
        yield* fs.readFileString(path.join(havenHome, "userdata", "statev2.sqlite")),
        "existing",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to import a home into itself", () =>
    Effect.gen(function* () {
      const { t3Home } = yield* seedT3Home;
      const error = yield* importT3State({ from: t3Home, to: t3Home }).pipe(Effect.flip);
      assert.include(error.message, "same directory");
    }).pipe(Effect.scoped),
  );
});
