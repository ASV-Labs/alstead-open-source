// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

import * as ServerActivation from "../serverActivation.ts";
import { verifySqliteIntegrity } from "./SqliteBackup.ts";
import {
  DEFAULT_SQLITE_BACKUP_INTERVAL_MS,
  DEFAULT_SQLITE_BACKUP_MAX_RETAINED,
  isInMemorySqlitePath,
  resolveSqliteBackupDir,
  resolveSqliteBackupScheduleConfig,
  runScheduledSqliteBackupOnce,
  SQLITE_BACKUP_ENABLED_ENV,
  SQLITE_BACKUP_INTERVAL_MS_ENV,
  startSqliteBackupMaintenance,
  type SqliteBackupRunOutcome,
} from "./SqliteBackupScheduler.ts";

function createTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function createWalDatabase(dbPath: string): NodeSqlite.DatabaseSync {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA wal_autocheckpoint = 0;");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
  db.exec("INSERT INTO items (id, value) VALUES (1, 'committed-wal-row');");
  return db;
}

describe("SqliteBackupScheduler (INF-005 / FABLE-REL-002)", () => {
  it("parses env defaults and disable / interval overrides cleanly", () => {
    assert.deepEqual(resolveSqliteBackupScheduleConfig({}), {
      enabled: true,
      intervalMs: DEFAULT_SQLITE_BACKUP_INTERVAL_MS,
    });
    assert.deepEqual(
      resolveSqliteBackupScheduleConfig({
        [SQLITE_BACKUP_ENABLED_ENV]: "0",
      }),
      {
        enabled: false,
        intervalMs: DEFAULT_SQLITE_BACKUP_INTERVAL_MS,
      },
    );
    assert.deepEqual(
      resolveSqliteBackupScheduleConfig({
        [SQLITE_BACKUP_ENABLED_ENV]: "false",
        [SQLITE_BACKUP_INTERVAL_MS_ENV]: "60000",
      }),
      {
        enabled: false,
        intervalMs: 60_000,
      },
    );
    assert.equal(DEFAULT_SQLITE_BACKUP_MAX_RETAINED, 7);
    assert.isTrue(isInMemorySqlitePath(":memory:"));
    assert.isTrue(isInMemorySqlitePath("file::memory:?cache=shared"));
    assert.isTrue(isInMemorySqlitePath("file:testdb?mode=memory&cache=shared"));
    assert.isFalse(isInMemorySqlitePath("/tmp/userdata/statev2.sqlite"));
  });

  it.effect("skips :memory: databases cleanly without creating a backup directory", () =>
    Effect.gen(function* () {
      const stateDir = createTempDir("alstead-sqlite-sched-mem-");
      try {
        const outcome = yield* runScheduledSqliteBackupOnce({
          dbPath: ":memory:",
          stateDir,
          env: {},
        });
        assert.deepEqual(outcome, { status: "skipped", reason: "in_memory" });

        const uriOutcome = yield* runScheduledSqliteBackupOnce({
          dbPath: "file::memory:?cache=shared",
          stateDir,
          env: {},
        });
        assert.deepEqual(uriOutcome, { status: "skipped", reason: "in_memory" });

        const scope = yield* Scope.make();
        const started = yield* startSqliteBackupMaintenance({
          dbPath: ":memory:",
          stateDir,
          env: {},
        }).pipe(Effect.provideService(Scope.Scope, scope));
        yield* Scope.close(scope, Effect.void as never);

        assert.isFalse(started);
        assert.isFalse(NodeFS.existsSync(resolveSqliteBackupDir(stateDir)));
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("skips cleanly when disabled via ALSTEAD_SQLITE_BACKUP_ENABLED=0", () =>
    Effect.gen(function* () {
      const stateDir = createTempDir("alstead-sqlite-sched-disabled-");
      const dbPath = NodePath.join(stateDir, "statev2.sqlite");
      let db: NodeSqlite.DatabaseSync | undefined;

      try {
        db = createWalDatabase(dbPath);
        const env = { [SQLITE_BACKUP_ENABLED_ENV]: "0" };

        const outcome = yield* runScheduledSqliteBackupOnce({
          dbPath,
          stateDir,
          env,
        });
        assert.deepEqual(outcome, { status: "skipped", reason: "disabled" });

        const scope = yield* Scope.make();
        const started = yield* startSqliteBackupMaintenance({
          dbPath,
          stateDir,
          env,
        }).pipe(Effect.provideService(Scope.Scope, scope));
        yield* Scope.close(scope, Effect.void as never);

        assert.isFalse(started);
        assert.isFalse(NodeFS.existsSync(resolveSqliteBackupDir(stateDir)));
      } finally {
        db?.close();
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "creates a verified snapshot under <stateDir>/backups/sqlite/ without blocking server startup",
    () =>
      Effect.gen(function* () {
        const stateDir = createTempDir("alstead-sqlite-sched-live-");
        const dbPath = NodePath.join(stateDir, "statev2.sqlite");
        const backupDir = resolveSqliteBackupDir(stateDir);
        let db: NodeSqlite.DatabaseSync | undefined;

        try {
          db = createWalDatabase(dbPath);
          const activationGate = yield* Deferred.make<void>();
          const firstRunDone = yield* Deferred.make<SqliteBackupRunOutcome>();
          const scope = yield* Scope.make();

          try {
            // Must return immediately even while ServerActivation has not opened yet.
            const started = yield* startSqliteBackupMaintenance({
              dbPath,
              stateDir,
              env: {},
              onRunComplete: (outcome) =>
                Deferred.succeed(firstRunDone, outcome).pipe(Effect.asVoid),
            }).pipe(
              Effect.provideService(
                ServerActivation.ServerActivation,
                Deferred.await(activationGate),
              ),
              Effect.provideService(Scope.Scope, scope),
            );

            assert.isTrue(started);
            // Parked behind ServerActivation: backup has not blocked startup or run yet.
            assert.isFalse(NodeFS.existsSync(backupDir));

            // Activate server and wait for the non-blocking background snapshot.
            yield* Deferred.succeed(activationGate, undefined);
            const outcome = yield* Deferred.await(firstRunDone);

            assert.equal(outcome.status, "completed");
            if (outcome.status === "completed") {
              assert.equal(outcome.result.integrityOk, true);
              assert.equal(NodePath.dirname(outcome.result.backupPath), backupDir);
              assert.isTrue(NodeFS.existsSync(outcome.result.backupPath));
              assert.equal(verifySqliteIntegrity(outcome.result.backupPath).ok, true);

              // Confirm WAL-committed row is present in the verified snapshot.
              const snapshotDb = new NodeSqlite.DatabaseSync(outcome.result.backupPath, {
                readOnly: true,
              });
              try {
                const rows = snapshotDb.prepare("SELECT id, value FROM items").all();
                assert.deepEqual(
                  rows.map((row) => ({ id: row["id"], value: row["value"] })),
                  [{ id: 1, value: "committed-wal-row" }],
                );
              } finally {
                snapshotDb.close();
              }
            }
          } finally {
            yield* Scope.close(scope, Effect.void as never);
          }
        } finally {
          db?.close();
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("retains at most 7 snapshots by default in <stateDir>/backups/sqlite/", () =>
    Effect.gen(function* () {
      const stateDir = createTempDir("alstead-sqlite-sched-retain-");
      const dbPath = NodePath.join(stateDir, "statev2.sqlite");
      const backupDir = resolveSqliteBackupDir(stateDir);
      let db: NodeSqlite.DatabaseSync | undefined;

      try {
        db = createWalDatabase(dbPath);
        for (let i = 0; i < 8; i += 1) {
          const outcome = yield* runScheduledSqliteBackupOnce({
            dbPath,
            stateDir,
            env: {},
          });
          assert.equal(outcome.status, "completed");
        }
        const files = NodeFS.readdirSync(backupDir).filter(
          (name) => name.startsWith("statev2-") && name.endsWith(".sqlite"),
        );
        assert.equal(files.length, 7);
      } finally {
        db?.close();
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  );
});
