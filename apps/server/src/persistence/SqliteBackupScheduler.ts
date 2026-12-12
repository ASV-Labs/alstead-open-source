// @effect-diagnostics nodeBuiltinImport:off - node:fs/promises and node:path inspect existing backup timestamps and derive the backup directory alongside SqliteBackup.ts.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import * as ServerActivation from "../serverActivation.ts";
import * as ServerConfig from "../config.ts";
import {
  backupSqliteDatabaseEffect,
  type SqliteBackupError,
  type SqliteBackupResult,
} from "./SqliteBackup.ts";

export const SQLITE_BACKUP_ENABLED_ENV = "ALSTEAD_SQLITE_BACKUP_ENABLED";
export const SQLITE_BACKUP_INTERVAL_MS_ENV = "ALSTEAD_SQLITE_BACKUP_INTERVAL_MS";
export const DEFAULT_SQLITE_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SQLITE_BACKUP_MAX_RETAINED = 7;
export const DEFAULT_SQLITE_BACKUP_PREFIX = "statev2";

const MIN_CONFIGURED_INTERVAL_MS = 1_000;
const DISABLED_ENV_VALUES = new Set(["0", "false", "no", "off"]);

export interface SqliteBackupScheduleConfig {
  readonly enabled: boolean;
  readonly intervalMs: number;
}

export interface ScheduledSqliteBackupOptions {
  readonly dbPath: string;
  readonly stateDir: string;
  readonly maxRetained?: number;
  readonly prefix?: string;
  readonly enabled?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface SqliteBackupMaintenanceOptions extends ScheduledSqliteBackupOptions {
  readonly intervalMs?: number;
  /**
   * Optional explicit delay before the first scheduled backup attempt.
   * When omitted, starts immediately after server activation unless a recent
   * snapshot within `intervalMs` already exists in `<stateDir>/backups/sqlite/`.
   */
  readonly initialDelayMs?: number;
  /** Optional observer called after each scheduled backup run finishes. */
  readonly onRunComplete?: (outcome: SqliteBackupRunOutcome) => Effect.Effect<void>;
}

export type SqliteBackupRunOutcome =
  | {
      readonly status: "skipped";
      readonly reason: "disabled" | "in_memory" | "source_missing";
    }
  | {
      readonly status: "completed";
      readonly result: SqliteBackupResult;
    }
  | {
      readonly status: "failed";
      readonly error: SqliteBackupError;
    };

export function resolveSqliteBackupDir(stateDir: string): string {
  return NodePath.join(stateDir, "backups", "sqlite");
}

export function isInMemorySqlitePath(dbPath: string): boolean {
  const normalized = dbPath.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === ":memory:" ||
    normalized.startsWith("file::memory:") ||
    /[?&]mode=memory(?:&|$)/u.test(normalized)
  );
}

export function resolveSqliteBackupScheduleConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SqliteBackupScheduleConfig {
  const rawEnabled = env[SQLITE_BACKUP_ENABLED_ENV]?.trim().toLowerCase();
  const enabled = rawEnabled === undefined || !DISABLED_ENV_VALUES.has(rawEnabled);

  const rawInterval = env[SQLITE_BACKUP_INTERVAL_MS_ENV]?.trim();
  const parsedInterval =
    rawInterval !== undefined && rawInterval.length > 0 ? Number(rawInterval) : Number.NaN;
  const intervalMs =
    Number.isFinite(parsedInterval) && parsedInterval >= MIN_CONFIGURED_INTERVAL_MS
      ? Math.floor(parsedInterval)
      : DEFAULT_SQLITE_BACKUP_INTERVAL_MS;

  return { enabled, intervalMs };
}

async function newestBackupAgeDelayMs(
  backupDir: string,
  prefix: string,
  intervalMs: number,
  nowMs: number,
): Promise<number> {
  try {
    const entries = await NodeFSP.readdir(backupDir, { withFileTypes: true });
    let newestMtimeMs: number | undefined;
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !entry.name.startsWith(`${prefix}-`) ||
        !entry.name.endsWith(".sqlite")
      ) {
        continue;
      }
      try {
        const stats = await NodeFSP.stat(NodePath.join(backupDir, entry.name));
        if (newestMtimeMs === undefined || stats.mtimeMs > newestMtimeMs) {
          newestMtimeMs = stats.mtimeMs;
        }
      } catch {
        // Ignore files pruned concurrently.
      }
    }
    if (newestMtimeMs === undefined) {
      return 0;
    }
    const elapsedMs = Math.max(0, nowMs - newestMtimeMs);
    return elapsedMs >= intervalMs ? 0 : intervalMs - elapsedMs;
  } catch {
    return 0;
  }
}

/**
 * Runs a single quiet WAL-safe `VACUUM INTO` snapshot with `PRAGMA integrity_check`
 * verification and retention pruning (`INF-005` / `FABLE-REL-002`).
 * Never fails: skips `:memory:` / disabled / missing-source cleanly and logs
 * unexpected failures as warnings so maintenance never disrupts the server.
 */
export const runScheduledSqliteBackupOnce = Effect.fn(
  "SqliteBackupScheduler.runScheduledSqliteBackupOnce",
)(function* (
  options: ScheduledSqliteBackupOptions,
): Effect.fn.Return<SqliteBackupRunOutcome, never, never> {
  const scheduleConfig = resolveSqliteBackupScheduleConfig(options.env);
  const enabled = options.enabled ?? scheduleConfig.enabled;
  if (!enabled) {
    return { status: "skipped", reason: "disabled" } as const;
  }
  if (isInMemorySqlitePath(options.dbPath)) {
    return { status: "skipped", reason: "in_memory" } as const;
  }

  const backupDir = resolveSqliteBackupDir(options.stateDir);
  const maxRetained = options.maxRetained ?? DEFAULT_SQLITE_BACKUP_MAX_RETAINED;
  const prefix = options.prefix ?? DEFAULT_SQLITE_BACKUP_PREFIX;

  const result = yield* Effect.result(
    backupSqliteDatabaseEffect({
      sourcePath: options.dbPath,
      backupDir,
      maxRetained,
      prefix,
    }),
  );

  if (result._tag === "Success") {
    yield* Effect.logInfo("Completed scheduled SQLite WAL-safe backup", {
      backupPath: result.success.backupPath,
      bytes: result.success.bytes,
      prunedCount: result.success.prunedCount,
      durationMs: result.success.durationMs,
    });
    return { status: "completed", result: result.success } as const;
  }

  if (result.failure.code === "SOURCE_NOT_FOUND") {
    yield* Effect.logDebug(
      "Skipped scheduled SQLite backup because source database does not exist",
      {
        sourcePath: options.dbPath,
      },
    );
    return { status: "skipped", reason: "source_missing" } as const;
  }

  yield* Effect.logWarning("Scheduled SQLite backup failed", {
    sourcePath: options.dbPath,
    backupDir,
    code: result.failure.code,
    message: result.failure.message,
  });
  return { status: "failed", error: result.failure } as const;
});

/**
 * Starts the quiet, non-blocking daily SQLite backup maintenance fiber parked
 * behind `ServerActivation`. Returns immediately without blocking startup, and
 * skips forking altogether when disabled via `ALSTEAD_SQLITE_BACKUP_ENABLED=0`
 * or when `dbPath` is `:memory:`.
 */
export const startSqliteBackupMaintenance = Effect.fn(
  "SqliteBackupScheduler.startSqliteBackupMaintenance",
)(function* (
  options: SqliteBackupMaintenanceOptions,
): Effect.fn.Return<boolean, never, Scope.Scope> {
  const scheduleConfig = resolveSqliteBackupScheduleConfig(options.env);
  const enabled = options.enabled ?? scheduleConfig.enabled;
  if (!enabled || isInMemorySqlitePath(options.dbPath)) {
    return false;
  }

  const intervalMs = Math.max(
    MIN_CONFIGURED_INTERVAL_MS,
    Math.floor(options.intervalMs ?? scheduleConfig.intervalMs),
  );
  const prefix = options.prefix ?? DEFAULT_SQLITE_BACKUP_PREFIX;
  const backupDir = resolveSqliteBackupDir(options.stateDir);

  const runOnce = runScheduledSqliteBackupOnce(options).pipe(
    Effect.tap((outcome) => options.onRunComplete?.(outcome) ?? Effect.void),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logWarning("Unexpected error in SQLite backup maintenance loop", { cause }),
    ),
  );

  const loop = Effect.gen(function* () {
    // Yield once so server activation / startup fibers always make progress first.
    yield* Effect.yieldNow;
    const nowMs = yield* Clock.currentTimeMillis;
    const initialDelayMs =
      options.initialDelayMs !== undefined
        ? Math.max(0, Math.floor(options.initialDelayMs))
        : yield* Effect.promise(() => newestBackupAgeDelayMs(backupDir, prefix, intervalMs, nowMs));
    if (initialDelayMs > 0) {
      yield* Effect.sleep(Duration.millis(initialDelayMs));
    }
    yield* runOnce.pipe(Effect.repeat(Schedule.spaced(Duration.millis(intervalMs))), Effect.asVoid);
  });

  yield* ServerActivation.forkParked(loop);
  return true;
});

export const layer: Layer.Layer<never, never, ServerConfig.ServerConfig> = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* startSqliteBackupMaintenance({
      dbPath: config.dbPath,
      stateDir: config.stateDir,
    });
  }),
);
