import * as HostProcess from "@alstead/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";

import { runMigrations } from "./Migrations.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import * as ServerConfig from "../config.ts";

// Size the -wal file is cut back to on the first commit after a WAL reset.
export const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

const hardenSqliteFilesPosix = (dbPath: string) =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return;
    const normalized = dbPath.trim().toLowerCase();
    if (normalized === "" || normalized === ":memory:" || normalized.startsWith("file::memory:")) {
      return;
    }
    const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
    if (Option.isNone(fsOption)) return;
    const fs = fsOption.value;
    for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      yield* fs.chmod(filePath, 0o600).pipe(Effect.catchCause(() => Effect.void));
    }
  });

const makeLayerSetup = (dbPath?: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000;`;
      yield* sql`PRAGMA foreign_keys = ON;`;
      yield* sql`PRAGMA journal_mode = WAL;`;
      // PASSIVE checkpoints never shrink the -wal file, so it otherwise keeps its
      // largest size until the last connection closes.
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
      yield* runMigrations();
      if (dbPath !== undefined) {
        yield* hardenSqliteFilesPosix(dbPath);
      }
    }),
  );

export const layerFromPath = Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const dbDir = path.dirname(dbPath);
  yield* fs.makeDirectory(dbDir, {
    recursive: true,
    ...(platform !== "win32" ? { mode: 0o700 } : {}),
  });
  if (platform !== "win32") {
    yield* fs.chmod(dbDir, 0o700).pipe(Effect.catchCause(() => Effect.void));
  }

  return Layer.provideMerge(
    makeLayerSetup(dbPath),
    NodeSqliteClient.layer({
      filename: dbPath,
      spanAttributes: {
        "db.name": path.basename(dbPath),
        "service.name": "alstead-workshop-server",
      },
    }),
  );
}, Layer.unwrap);

export const layerMemory = Layer.provideMerge(
  makeLayerSetup(),
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

export const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* initializeV2Database(dbPath);
    return layerFromPath(dbPath);
  }),
);
