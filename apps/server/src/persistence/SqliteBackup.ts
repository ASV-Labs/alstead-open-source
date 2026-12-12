// @effect-diagnostics nodeBuiltinImport:off - node:sqlite, node:fs/promises, node:path, and node:crypto are used directly for WAL-safe online VACUUM INTO backups without external dependencies.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const DEFAULT_MAX_RETAINED = 7;
const DEFAULT_PREFIX = "statev2";
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const SAFE_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

let backupSequence = 0;

export interface SqliteBackupOptions {
  readonly sourcePath: string;
  readonly backupDir: string;
  readonly maxRetained?: number;
  readonly prefix?: string;
  readonly busyTimeoutMs?: number;
  /**
   * Optional integrity verifier override (defaults to read-only
   * `PRAGMA integrity_check`). Primarily useful for testing failure cleanup.
   */
  readonly verifyIntegrity?: (dbPath: string) => SqliteIntegrityResult;
}

export interface SqliteIntegrityResult {
  readonly ok: boolean;
  readonly messages: ReadonlyArray<string>;
}

export interface SqliteBackupResult {
  readonly backupPath: string;
  readonly bytes: number;
  readonly integrityOk: true;
  readonly prunedCount: number;
  readonly durationMs: number;
}

export class SqliteBackupError extends Error {
  readonly code:
    | "INVALID_OPTION"
    | "SOURCE_NOT_FOUND"
    | "VACUUM_FAILED"
    | "INTEGRITY_CHECK_FAILED"
    | "PUBLISH_FAILED";

  constructor(
    code: SqliteBackupError["code"],
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "SqliteBackupError";
    this.code = code;
  }
}

function assertNoNulBytes(value: string, fieldName: string): void {
  if (value.includes("\0")) {
    throw new SqliteBackupError("INVALID_OPTION", `${fieldName} must not contain NUL bytes.`);
  }
}

function validateNonEmptyPath(value: string, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SqliteBackupError("INVALID_OPTION", `${fieldName} must be a non-empty path.`);
  }
  assertNoNulBytes(value, fieldName);
  return NodePath.resolve(value);
}

function validatePrefix(prefix: string): string {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new SqliteBackupError("INVALID_OPTION", "prefix must be a non-empty string.");
  }
  assertNoNulBytes(prefix, "prefix");
  if (!SAFE_PREFIX_PATTERN.test(prefix) || prefix.includes("..")) {
    throw new SqliteBackupError(
      "INVALID_OPTION",
      `prefix must match ${SAFE_PREFIX_PATTERN.source} and must not contain path traversal segments.`,
    );
  }
  return prefix;
}

function validateMaxRetained(maxRetained: number): number {
  if (!Number.isInteger(maxRetained) || maxRetained < 1) {
    throw new SqliteBackupError("INVALID_OPTION", "maxRetained must be a positive integer.");
  }
  return maxRetained;
}

function validateBusyTimeoutMs(busyTimeoutMs: number): number {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new SqliteBackupError("INVALID_OPTION", "busyTimeoutMs must be a non-negative integer.");
  }
  return busyTimeoutMs;
}

/**
 * Safely encodes a string as a SQLite single-quoted string literal, rejecting
 * NUL bytes and doubling embedded single quotes (`'` -> `''`).
 */
export function escapeSqliteStringLiteral(value: string): string {
  assertNoNulBytes(value, "SQLite string literal");
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Opens a SQLite database read-only and runs `PRAGMA integrity_check`.
 * Returns `ok: true` strictly when SQLite returns a single `"ok"` row.
 */
export function verifySqliteIntegrity(dbPath: string): SqliteIntegrityResult {
  const resolvedPath = validateNonEmptyPath(dbPath, "dbPath");
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(resolvedPath, { readOnly: true });
    const rows = db.prepare("PRAGMA integrity_check").all() as ReadonlyArray<
      Record<string, unknown>
    >;
    const messages = rows.map((row) => {
      const value = row["integrity_check"];
      return typeof value === "string" ? value : String(value);
    });
    const ok = messages.length === 1 && messages[0] === "ok";
    return { ok, messages };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, messages: [message] };
  } finally {
    db?.close();
  }
}

function formatBackupTimestamp(now: DateTime.Utc): string {
  return DateTime.formatIso(now).replaceAll(":", "-").replaceAll(".", "-");
}

function isMatchingBackupFile(name: string, prefix: string): boolean {
  return name.startsWith(`${prefix}-`) && name.endsWith(".sqlite");
}

async function pruneOldBackups(
  backupDir: string,
  prefix: string,
  maxRetained: number,
  protectedBackupName: string,
): Promise<number> {
  const entries = await NodeFSP.readdir(backupDir, { withFileTypes: true });
  const candidates: Array<{
    readonly name: string;
    readonly fullPath: string;
    readonly mtimeMs: number;
  }> = [];

  for (const entry of entries) {
    if (!entry.isFile() || !isMatchingBackupFile(entry.name, prefix)) {
      continue;
    }
    const fullPath = NodePath.join(backupDir, entry.name);
    try {
      const stats = await NodeFSP.stat(fullPath);
      candidates.push({
        name: entry.name,
        fullPath,
        mtimeMs: stats.mtimeMs,
      });
    } catch {
      // File may have been removed concurrently; skip it.
    }
  }

  if (candidates.length <= maxRetained) {
    return 0;
  }

  // Sort oldest-first; break ties deterministically by lexicographic timestamp/sequence name.
  candidates.sort((a, b) =>
    a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.name.localeCompare(b.name),
  );

  const toDeleteCount = candidates.length - maxRetained;
  let prunedCount = 0;

  for (const candidate of candidates) {
    if (prunedCount >= toDeleteCount) {
      break;
    }
    if (candidate.name === protectedBackupName) {
      continue;
    }
    try {
      await NodeFSP.unlink(candidate.fullPath);
      prunedCount += 1;
    } catch {
      // Ignore already-deleted files during concurrent pruning.
    }
  }

  return prunedCount;
}

/**
 * Creates a WAL-safe online SQLite snapshot via `VACUUM INTO`, verifies it with
 * read-only `PRAGMA integrity_check`, atomically publishes it into `backupDir`,
 * and prunes oldest snapshots beyond `maxRetained` (`INF-005` / `FABLE-REL-002`).
 */
export async function backupSqliteDatabase(
  options: SqliteBackupOptions,
): Promise<SqliteBackupResult> {
  const startedAt = performance.now();

  const sourcePath = validateNonEmptyPath(options.sourcePath, "sourcePath");
  const backupDir = validateNonEmptyPath(options.backupDir, "backupDir");
  const maxRetained = validateMaxRetained(options.maxRetained ?? DEFAULT_MAX_RETAINED);
  const prefix = validatePrefix(options.prefix ?? DEFAULT_PREFIX);
  const busyTimeoutMs = validateBusyTimeoutMs(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  const verifyIntegrity = options.verifyIntegrity ?? verifySqliteIntegrity;

  // Verify source database exists and is a regular file.
  try {
    const sourceStats = await NodeFSP.stat(sourcePath);
    if (!sourceStats.isFile()) {
      throw new SqliteBackupError(
        "SOURCE_NOT_FOUND",
        `SQLite source path is not a regular file: ${sourcePath}`,
      );
    }
  } catch (error) {
    if (error instanceof SqliteBackupError) {
      throw error;
    }
    throw new SqliteBackupError(
      "SOURCE_NOT_FOUND",
      `SQLite source database does not exist or is unreadable: ${sourcePath}`,
      { cause: error },
    );
  }

  const isPosix = HostProcess.Platform.defaultValue() !== "win32";
  await NodeFSP.mkdir(backupDir, {
    recursive: true,
    ...(isPosix ? { mode: 0o700 } : {}),
  });
  if (isPosix) {
    await NodeFSP.chmod(backupDir, 0o700);
  }

  const timestamp = formatBackupTimestamp(DateTime.nowUnsafe());
  const sequence = String(++backupSequence).padStart(6, "0");
  const nonce = NodeCrypto.randomBytes(4).toString("hex");
  const baseName = `${prefix}-${timestamp}-${sequence}-${nonce}.sqlite`;
  const tmpPath = NodePath.join(backupDir, `.${baseName}.tmp`);
  const finalPath = NodePath.join(backupDir, baseName);

  let published = false;
  try {
    // Run WAL-safe VACUUM INTO from a read-only connection so concurrent writers
    // can continue committing WAL frames while the consistent snapshot is built.
    let sourceDb: NodeSqlite.DatabaseSync | undefined;
    try {
      sourceDb = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
      sourceDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      sourceDb.exec(`VACUUM INTO ${escapeSqliteStringLiteral(tmpPath)};`);
    } catch (error) {
      throw new SqliteBackupError(
        "VACUUM_FAILED",
        `Failed to VACUUM INTO snapshot from ${sourcePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    } finally {
      sourceDb?.close();
    }

    // Harden snapshot permissions to 0o600 on POSIX before publishing into backupDir (F-17).
    if (isPosix) {
      await NodeFSP.chmod(tmpPath, 0o600);
    }

    // Open the generated snapshot read-only and assert PRAGMA integrity_check === "ok".
    const integrity = verifyIntegrity(tmpPath);
    if (!integrity.ok) {
      throw new SqliteBackupError(
        "INTEGRITY_CHECK_FAILED",
        `SQLite backup integrity_check failed: ${integrity.messages.join("; ") || "unknown error"}`,
      );
    }

    let bytes: number;
    try {
      const tmpStats = await NodeFSP.stat(tmpPath);
      bytes = tmpStats.size;
      await NodeFSP.rename(tmpPath, finalPath);
      published = true;
    } catch (error) {
      throw new SqliteBackupError(
        "PUBLISH_FAILED",
        `Failed to publish verified SQLite backup to ${finalPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }

    const prunedCount = await pruneOldBackups(backupDir, prefix, maxRetained, baseName);
    const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);

    return {
      backupPath: finalPath,
      bytes,
      integrityOk: true,
      prunedCount,
      durationMs,
    };
  } finally {
    if (!published) {
      await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}

export const backupSqliteDatabaseEffect = (
  options: SqliteBackupOptions,
): Effect.Effect<SqliteBackupResult, SqliteBackupError> =>
  Effect.tryPromise({
    try: () => backupSqliteDatabase(options),
    catch: (error) =>
      error instanceof SqliteBackupError
        ? error
        : new SqliteBackupError(
            "PUBLISH_FAILED",
            error instanceof Error ? error.message : String(error),
            { cause: error },
          ),
  });
