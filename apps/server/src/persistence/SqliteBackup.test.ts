// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";

import {
  backupSqliteDatabase,
  escapeSqliteStringLiteral,
  SqliteBackupError,
  verifySqliteIntegrity,
} from "./SqliteBackup.ts";

function createTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

async function expectBackupError(
  fn: () => Promise<unknown>,
  expectedCode: SqliteBackupError["code"],
): Promise<SqliteBackupError> {
  try {
    await fn();
  } catch (error) {
    assert.instanceOf(error, SqliteBackupError);
    const backupError = error as SqliteBackupError;
    assert.equal(backupError.code, expectedCode);
    return backupError;
  }
  assert.fail(`Expected SqliteBackupError(${expectedCode}) to be thrown`);
}

describe("SqliteBackup (INF-005 / FABLE-REL-002)", () => {
  it("backs up an active WAL-mode SQLite database with WAL writes intact and passes integrity_check", async () => {
    const tempDir = createTempDir("alstead-sqlite-backup-wal-");
    const sourcePath = NodePath.join(tempDir, "statev2.sqlite");
    const backupDir = NodePath.join(tempDir, "backups");
    let writerDb: NodeSqlite.DatabaseSync | undefined;

    try {
      writerDb = new NodeSqlite.DatabaseSync(sourcePath);
      writerDb.exec("PRAGMA journal_mode = WAL;");
      writerDb.exec("PRAGMA wal_autocheckpoint = 0;");
      writerDb.exec(
        "CREATE TABLE records (id INTEGER PRIMARY KEY, label TEXT NOT NULL, payload TEXT NOT NULL);",
      );
      writerDb.exec(
        "INSERT INTO records (id, label, payload) VALUES (1, 'initial', 'before-wal'), (2, 'second', 'row-two');",
      );
      // Add another committed WAL transaction while keeping the writer open and uncheckpointed.
      writerDb.exec(
        "INSERT INTO records (id, label, payload) VALUES (3, 'wal-active', 'committed-in-wal');",
      );

      assert.isTrue(NodeFS.existsSync(`${sourcePath}-wal`));
      assert.isAbove(NodeFS.statSync(`${sourcePath}-wal`).size, 0);

      const result = await backupSqliteDatabase({
        sourcePath,
        backupDir,
      });

      assert.equal(result.integrityOk, true);
      assert.isAbove(result.bytes, 0);
      assert.equal(result.prunedCount, 0);
      assert.isAtLeast(result.durationMs, 0);
      assert.equal(NodePath.dirname(result.backupPath), backupDir);
      assert.isTrue(NodePath.basename(result.backupPath).startsWith("statev2-"));
      assert.isTrue(NodePath.basename(result.backupPath).endsWith(".sqlite"));

      // No leftover temporary files in backupDir.
      const files = NodeFS.readdirSync(backupDir);
      assert.deepEqual(files, [NodePath.basename(result.backupPath)]);

      // F-17: On POSIX, backupDir is 0o700 and created SQLite backup files are 0o600.
      if (HostProcess.Platform.defaultValue() !== "win32") {
        assert.equal(NodeFS.statSync(backupDir).mode & 0o777, 0o700);
        assert.equal(NodeFS.statSync(result.backupPath).mode & 0o777, 0o600);
      }

      // Verify backup snapshot contains every committed row (including WAL writes).
      const snapshotDb = new NodeSqlite.DatabaseSync(result.backupPath, { readOnly: true });
      try {
        const rows = snapshotDb
          .prepare("SELECT id, label, payload FROM records ORDER BY id ASC")
          .all();
        assert.deepEqual(
          rows.map((row) => ({
            id: row["id"],
            label: row["label"],
            payload: row["payload"],
          })),
          [
            { id: 1, label: "initial", payload: "before-wal" },
            { id: 2, label: "second", payload: "row-two" },
            { id: 3, label: "wal-active", payload: "committed-in-wal" },
          ],
        );
      } finally {
        snapshotDb.close();
      }
    } finally {
      writerDb?.close();
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("prunes oldest snapshots beyond maxRetained while leaving exact newest backups and unrelated files", async () => {
    const tempDir = createTempDir("alstead-sqlite-backup-prune-");
    const sourcePath = NodePath.join(tempDir, "statev2.sqlite");
    const backupDir = NodePath.join(tempDir, "backups");
    let writerDb: NodeSqlite.DatabaseSync | undefined;

    try {
      writerDb = new NodeSqlite.DatabaseSync(sourcePath);
      writerDb.exec("PRAGMA journal_mode = WAL;");
      writerDb.exec("CREATE TABLE versions (v INTEGER PRIMARY KEY);");

      NodeFS.mkdirSync(backupDir, { recursive: true });
      const unrelatedPath = NodePath.join(backupDir, "other-2020-01-01.sqlite");
      NodeFS.writeFileSync(unrelatedPath, "unrelated");

      const createdPaths: Array<string> = [];
      for (let version = 1; version <= 4; version += 1) {
        writerDb.exec(`INSERT INTO versions (v) VALUES (${version});`);
        const result = await backupSqliteDatabase({
          sourcePath,
          backupDir,
          maxRetained: 2,
          prefix: "statev2",
        });
        createdPaths.push(result.backupPath);

        if (version <= 2) {
          assert.equal(result.prunedCount, 0);
        } else {
          assert.equal(result.prunedCount, 1);
        }
      }

      // Oldest 2 pruned; newest 2 retained; unrelated file untouched.
      assert.isFalse(NodeFS.existsSync(createdPaths[0]!));
      assert.isFalse(NodeFS.existsSync(createdPaths[1]!));
      assert.isTrue(NodeFS.existsSync(createdPaths[2]!));
      assert.isTrue(NodeFS.existsSync(createdPaths[3]!));
      assert.isTrue(NodeFS.existsSync(unrelatedPath));

      const remainingStatev2 = NodeFS.readdirSync(backupDir)
        .filter((name) => name.startsWith("statev2-") && name.endsWith(".sqlite"))
        .sort();
      assert.deepEqual(
        remainingStatev2,
        [NodePath.basename(createdPaths[2]!), NodePath.basename(createdPaths[3]!)].sort(),
      );
    } finally {
      writerDb?.close();
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("properly escapes single quotes in SQLite string literals and paths", async () => {
    assert.equal(
      escapeSqliteStringLiteral("/tmp/o'brien/a''b.sqlite"),
      "'/tmp/o''brien/a''''b.sqlite'",
    );

    const tempDir = createTempDir("alstead-sqlite-backup-quote-");
    const sourcePath = NodePath.join(tempDir, "o'brien.sqlite");
    const backupDir = NodePath.join(tempDir, "o'brien's-backups");
    let writerDb: NodeSqlite.DatabaseSync | undefined;

    try {
      writerDb = new NodeSqlite.DatabaseSync(sourcePath);
      writerDb.exec("PRAGMA journal_mode = WAL;");
      writerDb.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('ok');");

      const result = await backupSqliteDatabase({ sourcePath, backupDir });
      assert.equal(result.integrityOk, true);
      assert.isTrue(NodeFS.existsSync(result.backupPath));
    } finally {
      writerDb?.close();
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("removes temp file and fails cleanly when integrity_check fails", async () => {
    const tempDir = createTempDir("alstead-sqlite-backup-corrupt-");
    const sourcePath = NodePath.join(tempDir, "statev2.sqlite");
    const backupDir = NodePath.join(tempDir, "backups");
    const corruptFile = NodePath.join(tempDir, "corrupt.sqlite");
    let writerDb: NodeSqlite.DatabaseSync | undefined;

    try {
      // Direct integrity_check failure on a corrupt file.
      NodeFS.writeFileSync(corruptFile, "not a valid sqlite database payload");
      const corruptIntegrity = verifySqliteIntegrity(corruptFile);
      assert.isFalse(corruptIntegrity.ok);
      assert.isAbove(corruptIntegrity.messages.length, 0);

      // End-to-end backup failure cleanup when integrity verification rejects the snapshot.
      writerDb = new NodeSqlite.DatabaseSync(sourcePath);
      writerDb.exec("PRAGMA journal_mode = WAL;");
      writerDb.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);");

      await expectBackupError(
        () =>
          backupSqliteDatabase({
            sourcePath,
            backupDir,
            verifyIntegrity: () => ({
              ok: false,
              messages: ["*** in database main *** Page 2: btreeInitPage() returns error code 11"],
            }),
          }),
        "INTEGRITY_CHECK_FAILED",
      );

      // Neither temp file nor final snapshot remains in backupDir.
      assert.deepEqual(NodeFS.readdirSync(backupDir), []);
    } finally {
      writerDb?.close();
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails cleanly on missing sourcePath, NUL byte paths, path traversal prefix, or invalid maxRetained", async () => {
    const tempDir = createTempDir("alstead-sqlite-backup-invalid-");
    const missingPath = NodePath.join(tempDir, "does-not-exist.sqlite");
    const backupDir = NodePath.join(tempDir, "backups");

    try {
      await expectBackupError(
        () => backupSqliteDatabase({ sourcePath: missingPath, backupDir }),
        "SOURCE_NOT_FOUND",
      );

      // Passing a directory as sourcePath also fails cleanly.
      await expectBackupError(
        () => backupSqliteDatabase({ sourcePath: tempDir, backupDir }),
        "SOURCE_NOT_FOUND",
      );

      // NUL bytes in sourcePath, backupDir, or prefix are rejected.
      await expectBackupError(
        () => backupSqliteDatabase({ sourcePath: `${missingPath}\0evil`, backupDir }),
        "INVALID_OPTION",
      );
      await expectBackupError(
        () => backupSqliteDatabase({ sourcePath: missingPath, backupDir: `${backupDir}\0evil` }),
        "INVALID_OPTION",
      );
      await expectBackupError(
        () =>
          backupSqliteDatabase({
            sourcePath: missingPath,
            backupDir,
            prefix: "statev2\0evil",
          }),
        "INVALID_OPTION",
      );

      // Path traversal / unsafe prefixes rejected.
      await expectBackupError(
        () =>
          backupSqliteDatabase({
            sourcePath: missingPath,
            backupDir,
            prefix: "../escape",
          }),
        "INVALID_OPTION",
      );

      // Invalid maxRetained rejected.
      await expectBackupError(
        () =>
          backupSqliteDatabase({
            sourcePath: missingPath,
            backupDir,
            maxRetained: 0,
          }),
        "INVALID_OPTION",
      );
      await expectBackupError(
        () =>
          backupSqliteDatabase({
            sourcePath: missingPath,
            backupDir,
            maxRetained: 1.5,
          }),
        "INVALID_OPTION",
      );
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
