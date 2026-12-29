// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@alstead/shared/HostProcess";
import {
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  RunId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskUpsertInput,
} from "@alstead/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked, ServerActivation } from "../serverActivation.ts";
import {
  type ExtendedScheduledTaskSchedule,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
  normalizeTimeZone,
  parseCronExpression,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";

/** Path prefix of the environment route that receives webhook requests. */
export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";
/** Deliveries kept per task; older ones are pruned on insert. */
const WEBHOOK_DELIVERY_RETENTION = 50;
/** Body text kept in the delivery log. Larger bodies are cut and flagged. */
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
/** Rendered prompt text kept in the delivery log. */
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
/** Deliveries one task may hold at once, running or waiting their turn. */
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
/** Accepted deliveries per task per minute, enforced here as well as on the relay because the tunnel hostname is public too. */
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
/** Rejected-signature log events per task per minute (separate from accepted deliveries so forged floods cannot DoS valid hooks). */
const WEBHOOK_REJECTED_SIGNATURE_LOG_LIMIT_PER_MINUTE = 60;
/** Maximum entries kept in the direct-webhook replay deduplication cache. */
const WEBHOOK_DIRECT_REPLAY_CACHE_MAX_ENTRIES = 5_000;
/** Default replay deduplication TTL for direct webhooks when `maxDeliveryAgeMinutes` is unset. */
const WEBHOOK_DIRECT_REPLAY_DEFAULT_TTL_MS = 5 * 60_000;
/** Upper bound on direct-webhook replay deduplication TTL. */
const WEBHOOK_DIRECT_REPLAY_MAX_TTL_MS = 24 * 60 * 60_000;
const DIRECT_TIMESTAMP_HEADERS = [
  "webhook-timestamp",
  "svix-timestamp",
  "x-webhook-timestamp",
  "x-alstead-timestamp",
  "x-t3-timestamp",
  "x-request-timestamp",
] as const;
const DIRECT_IDEMPOTENCY_HEADERS = [
  "webhook-id",
  "svix-id",
  "idempotency-key",
  "x-idempotency-key",
  "x-webhook-id",
  "x-github-delivery",
  "linear-delivery",
] as const;
const MAX_DIRECT_IDEMPOTENCY_KEY_LENGTH = 256;

function parseDirectWebhookTimestamp(
  headers: Readonly<Record<string, string>>,
): DateTime.DateTime | undefined {
  for (const name of DIRECT_TIMESTAMP_HEADERS) {
    const raw = headers[name]?.trim();
    if (!raw) continue;
    if (/^\d{10,16}$/.test(raw)) {
      const numeric = Number(raw);
      if (!Number.isFinite(numeric)) continue;
      const ms = raw.length >= 13 ? numeric : numeric * 1_000;
      const parsed = DateTime.make(ms);
      if (Option.isSome(parsed)) return parsed.value;
      continue;
    }
    const parsed = DateTime.make(raw);
    if (Option.isSome(parsed)) return parsed.value;
  }
  return undefined;
}

function extractDirectIdempotencyKey(
  headers: Readonly<Record<string, string>>,
): string | undefined {
  for (const name of DIRECT_IDEMPOTENCY_HEADERS) {
    const raw = headers[name]?.trim();
    if (raw && raw.length <= MAX_DIRECT_IDEMPOTENCY_KEY_LENGTH) {
      return `${name}:${raw}`;
    }
  }
  return undefined;
}
/** Timeout for user-configured 0-token pre-check gate scripts on scheduled runs. */
export const SCHEDULED_TASK_GATE_TIMEOUT_MS = 60_000;
/** Default bounded parallelism for executing due scheduled tasks (prevents head-of-line blocking by slow gate scripts). */
export const DEFAULT_SCHEDULED_TASK_POLL_CONCURRENCY = 4;
/** Default upper bound for tracking a scheduled agent turn to true completion before timing out. */
export const SCHEDULED_TASK_RUN_TIMEOUT_MS = 60 * 60_000;
/** Per-slice wait duration while polling `waitForThread` for true scheduled run completion. */
const SCHEDULED_TASK_WAIT_SLICE_MS = 10 * 60_000;

export interface ScheduledTaskDispatchRetryConfig {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Optional RNG in `[0, 1)` for full-jitter backoff (defaults to `Math.random`). */
  readonly jitterRandom?: () => number;
}

export const DEFAULT_SCHEDULED_TASK_DISPATCH_RETRY: ScheduledTaskDispatchRetryConfig = {
  maxAttempts: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 10_000,
};

export class ScheduledTaskPollConcurrency extends Context.Reference<number>(
  "@alstead/server/scheduledTasks/ScheduledTaskPollConcurrency",
  { defaultValue: () => DEFAULT_SCHEDULED_TASK_POLL_CONCURRENCY },
) {}

export class ScheduledTaskRunTimeoutMs extends Context.Reference<number>(
  "@alstead/server/scheduledTasks/ScheduledTaskRunTimeoutMs",
  { defaultValue: () => SCHEDULED_TASK_RUN_TIMEOUT_MS },
) {}

export class ScheduledTaskDispatchRetryPolicy extends Context.Reference<ScheduledTaskDispatchRetryConfig>(
  "@alstead/server/scheduledTasks/ScheduledTaskDispatchRetryPolicy",
  { defaultValue: () => DEFAULT_SCHEDULED_TASK_DISPATCH_RETRY },
) {}

/**
 * Optional default IANA timezone (e.g. `"America/New_York"`, `"Australia/Sydney"`)
 * used when computing fixed-time and cron schedules when no per-task timezone override
 * is configured. Defaults to the host local timezone (`undefined`).
 */
export class ScheduledTaskDefaultTimeZone extends Context.Reference<string | undefined>(
  "@alstead/server/scheduledTasks/ScheduledTaskDefaultTimeZone",
  { defaultValue: () => undefined },
) {}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

function isNonRetryableDispatchError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const tag = (error as { readonly _tag?: unknown })._tag;
  return (
    tag === "ThreadManagementProviderInstanceDisabledError" ||
    tag === "ThreadManagementThreadArchivedError" ||
    tag === "ThreadManagementThreadNotFoundError" ||
    tag === "ThreadLaunchBaseRefError"
  );
}

/**
 * Computes full-jitter exponential backoff delay for transient dispatch retries.
 * Returns a positive integer duration in `[1, min(maxDelayMs, baseDelayMs * 2^(attempt - 1))]`.
 */
export function computeScheduledDispatchRetryDelayMs(
  attempt: number,
  policy: ScheduledTaskDispatchRetryConfig,
): number {
  const baseDelayMs = Math.max(1, Math.floor(policy.baseDelayMs));
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(policy.maxDelayMs));
  const exponent = Math.max(0, attempt - 1);
  const ceilingMs = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  const rand = policy.jitterRandom ?? Math.random;
  const rawSample = rand();
  const sample = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 1;
  return Math.max(1, Math.round(ceilingMs * sample));
}

function extractLaunchedRunTarget(
  launched: ThreadLaunchService.ThreadLaunchResult | undefined,
): { readonly threadId: ThreadId; readonly runId: RunId | undefined } | null {
  const threadId = launched?.threadId;
  if (threadId === undefined) return null;
  const runs = launched?.projection?.runs;
  const activeRun = Array.isArray(runs)
    ? (runs.findLast((run) => !TERMINAL_RUN_STATUSES.has(run.status)) ?? runs.at(-1))
    : undefined;
  return { threadId, runId: activeRun?.id };
}

export type GateScriptOutcome =
  | { readonly _tag: "passed" }
  | { readonly _tag: "skipped"; readonly exitCode: number | null; readonly signal: string | null }
  | { readonly _tag: "timed_out" }
  | { readonly _tag: "error"; readonly message: string };

export function runGateScriptShell(input: {
  readonly script: string;
  readonly cwd: string | undefined;
  readonly timeoutMs: number;
}): Effect.Effect<GateScriptOutcome> {
  return Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const runProcess = Effect.callback<GateScriptOutcome>((resume) => {
      const command = isWindows ? "cmd.exe" : "bash";
      const args = isWindows ? ["/d", "/s", "/c", `"${input.script}"`] : ["-lc", input.script];
      let settled = false;

      // Spawn in its own POSIX process group (`detached: true`) so timeout/abort
      // kills the entire process tree (shell + all grandchild processes).
      // On Windows, `cmd.exe /d /s /c` requires `windowsVerbatimArguments: true`
      // with outer quotes so quoted paths/commands are not mangled by libuv.
      const child = NodeChildProcess.spawn(command, args, {
        cwd: input.cwd,
        stdio: "ignore",
        windowsHide: true,
        detached: !isWindows,
        ...(isWindows ? { windowsVerbatimArguments: true } : {}),
      });

      const killProcessTree = () => {
        const pid = child.pid;
        if (isWindows && pid !== undefined && pid > 0) {
          try {
            NodeChildProcess.spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
              timeout: 3_000,
            });
          } catch {
            // Fall through to direct child kill.
          }
        }
        if (!isWindows && pid !== undefined && pid > 0) {
          try {
            process.kill(-pid, "SIGKILL");
            return;
          } catch {
            // Process group may already have exited; fall back to direct child kill.
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      };

      const finish = (outcome: GateScriptOutcome) => {
        if (settled) return;
        settled = true;
        resume(Effect.succeed(outcome));
      };

      child.once("error", (error) => {
        finish({
          _tag: "error",
          message: error.message || "Failed to execute gate script.",
        });
      });

      child.once("close", (code, signal) => {
        if (code === 0) {
          finish({ _tag: "passed" });
          return;
        }
        finish({
          _tag: "skipped",
          exitCode: code,
          signal,
        });
      });

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          killProcessTree();
        }
      });
    });

    const outcome = yield* runProcess.pipe(Effect.timeoutOption(Duration.millis(input.timeoutMs)));
    return Option.getOrElse(outcome, (): GateScriptOutcome => ({ _tag: "timed_out" }));
  });
}

export class ScheduledTaskGateRunner extends Context.Reference<
  (input: {
    readonly script: string;
    readonly cwd: string | undefined;
    readonly timeoutMs: number;
  }) => Effect.Effect<GateScriptOutcome>
>("@alstead/server/scheduledTasks/ScheduledTaskGateRunner", {
  defaultValue: () => runGateScriptShell,
}) {}

/**
 * Where a webhook task's public URL points: `${relayHookBaseUrl}/${taskId}/${token}`.
 * Null when the environment has no managed tunnel on Haven Connect; clients then show the path.
 */
interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

/**
 * The relay's hook URL prefix for this environment. The relay finds the
 * environment by its managed tunnel's key (the tunnel name's last segment),
 * so the URL never reveals the environment id.
 */
export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "@alstead/server/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

/** A queued webhook delivery that no longer applies to its task; `reason` is shown in the delivery log. */
class WebhookDeliverySkipped extends Data.TaggedError("WebhookDeliverySkipped")<{
  readonly reason: string;
}> {}

interface RateWindow {
  readonly accepted: ReadonlyArray<number>;
  /** Whether a rejection was already logged in this window. */
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  /** Set by Haven Connect; the same id is never dispatched twice. */
  readonly relayDeliveryId?: string;
  /** When the relay received a held request; defaults to now. */
  readonly receivedAt?: string;
}

/** What the HTTP route should answer. `not_found` covers unknown hooks and wrong tokens alike. */
/**
 * What happened to one webhook request, as recorded in metrics and spans.
 * Sent back to the relay as `x-t3-hook-outcome`; never request contents.
 */
export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "not_found"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      /** A 202 covers more than a started run; this says which. */
      readonly outcome: "accepted" | "duplicate" | "prompt_too_long";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | {
      readonly _tag: "rate_limited";
      /** Too many requests to this hook, or too many runs already waiting. */
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  readonly gate_script: string | null;
}

interface WebhookDeliveryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_bytes: number;
  readonly body_truncated: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly rendered_prompt: string | null;
  readonly error: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    /** Emits the full task list on subscribe and again after every change (CRUD, run transitions, reschedules). */
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    /** Partial update flipping only the enabled flag; never touches other fields. */
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<ScheduledTaskRunNowResult, ScheduledTaskError>;
    /** Issues a new URL token for a webhook task; the old URL stops working at once. */
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /**
     * Verifies, logs and dispatches one webhook request. Returns as soon as the
     * delivery is logged; the run itself continues in the background so senders
     * with short timeouts get their answer immediately.
     */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("@alstead/server/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  effectiveSchedule?: ExtendedScheduledTaskSchedule,
  defaultTimeZone?: string,
): string | null {
  if (!task.enabled) return null;
  // A stored interval can decode yet overflow the representable DateTime
  // range; an unrepresentable occurrence means the task has no next run.
  try {
    const schedule = effectiveSchedule ?? task.schedule;
    const next = nextScheduledRunAt(
      schedule,
      from,
      defaultTimeZone === undefined ? undefined : { timeZone: defaultTimeZone },
    );
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

interface ScheduleMetadataRow {
  readonly task_id: string;
  readonly time_zone: string | null;
  readonly cron_expression: string | null;
}

interface PendingWebhookDispatchRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly task_created_at: string;
  readonly rendered_prompt: string;
  readonly enqueued_at: string;
}

interface ActiveRunRow {
  readonly task_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly started_at: string;
}

const ensureScheduledTaskInternalTables = (sql: SqlClient.SqlClient) =>
  Effect.all([
    sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_schedule_metadata (
        task_id TEXT PRIMARY KEY,
        time_zone TEXT,
        cron_expression TEXT,
        updated_at TEXT NOT NULL
      )
    `,
    sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_webhook_pending_dispatches (
        delivery_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        task_created_at TEXT NOT NULL,
        rendered_prompt TEXT NOT NULL,
        enqueued_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
      )
    `,
    sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_active_runs (
        task_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        started_at TEXT NOT NULL
      )
    `,
  ]).pipe(Effect.asVoid);

function applyScheduleMetadata(
  baseSchedule: ScheduledTask["schedule"],
  metadata: ScheduleMetadataRow | undefined,
  defaultTimeZone: string | undefined,
): ExtendedScheduledTaskSchedule {
  const effectiveTimeZone = metadata?.time_zone ?? defaultTimeZone ?? undefined;
  if (
    metadata?.cron_expression !== null &&
    metadata?.cron_expression !== undefined &&
    baseSchedule.type !== "webhook"
  ) {
    return {
      type: "cron",
      expression: metadata.cron_expression,
      ...(effectiveTimeZone === undefined ? {} : { timeZone: effectiveTimeZone }),
    };
  }
  if (baseSchedule.type === "fixed_time" && effectiveTimeZone !== undefined) {
    return {
      ...baseSchedule,
      timeZone: effectiveTimeZone,
    };
  }
  return baseSchedule;
}

/**
 * Configures optional server-side IANA timezone and/or standard 5-field cron schedule metadata
 * for an existing scheduled task without breaking `@alstead/contracts` wire schemas, and
 * recomputes `next_run_at` immediately.
 */
export const setTaskScheduleMetadata = Effect.fn("ScheduledTaskService.setTaskScheduleMetadata")(
  function* (input: {
    readonly taskId: ScheduledTaskId;
    readonly timeZone?: string | null;
    readonly cronExpression?: string | null;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const defaultTimeZone = yield* ScheduledTaskDefaultTimeZone;
    yield* ensureScheduledTaskInternalTables(sql).pipe(
      Effect.mapError((cause) =>
        taskError("Could not initialize schedule metadata table.", {
          taskId: input.taskId,
          cause,
        }),
      ),
    );
    const normalizedTimeZone =
      input.timeZone === undefined || input.timeZone === null
        ? null
        : normalizeTimeZone(input.timeZone);
    if (input.timeZone !== undefined && input.timeZone !== null && normalizedTimeZone === null) {
      return yield* taskError(`Invalid IANA timezone: ${input.timeZone}`, {
        taskId: input.taskId,
      });
    }
    const normalizedCron =
      input.cronExpression === undefined || input.cronExpression === null
        ? null
        : input.cronExpression.trim();
    if (normalizedCron !== null && parseCronExpression(normalizedCron) === null) {
      return yield* taskError(`Invalid cron expression: ${input.cronExpression}`, {
        taskId: input.taskId,
      });
    }
    const rows = yield* sql<ScheduledTaskRow>`
      SELECT * FROM scheduled_tasks WHERE task_id = ${input.taskId}
    `.pipe(
      Effect.mapError((cause) =>
        taskError("Could not load schedule task.", { taskId: input.taskId, cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* taskError("Schedule task not found.", { taskId: input.taskId });
    }
    const task = yield* decodeRow(row);
    const now = yield* localNow;
    const nowIso = iso(now);
    const metadataRow: ScheduleMetadataRow | undefined =
      normalizedTimeZone === null && normalizedCron === null
        ? undefined
        : {
            task_id: input.taskId,
            time_zone: normalizedTimeZone,
            cron_expression: normalizedCron,
          };
    const effectiveSchedule = applyScheduleMetadata(task.schedule, metadataRow, defaultTimeZone);
    const recomputedNextRunAt = nextRunAt(task, now, effectiveSchedule, defaultTimeZone);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (metadataRow === undefined) {
            yield* sql`DELETE FROM scheduled_task_schedule_metadata WHERE task_id = ${input.taskId}`;
          } else {
            yield* sql`
              INSERT INTO scheduled_task_schedule_metadata (task_id, time_zone, cron_expression, updated_at)
              VALUES (${input.taskId}, ${normalizedTimeZone}, ${normalizedCron}, ${nowIso})
              ON CONFLICT (task_id) DO UPDATE SET
                time_zone = excluded.time_zone,
                cron_expression = excluded.cron_expression,
                updated_at = excluded.updated_at
            `;
          }
          yield* sql`
            UPDATE scheduled_tasks
            SET next_run_at = ${recomputedNextRunAt},
                updated_at = ${nowIso}
            WHERE task_id = ${input.taskId}
          `;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task metadata.", { taskId: input.taskId, cause }),
        ),
      );
    return {
      taskId: input.taskId,
      timeZone: normalizedTimeZone,
      cronExpression: normalizedCron,
      nextRunAt: recomputedNextRunAt,
    };
  },
);

function errorMessage(error: unknown): string {
  if (Cause.isCause(error)) return Cause.pretty(error);
  if (error instanceof Error) return error.message;
  return String(error);
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

const decodeRow = (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) =>
  Effect.gen(function* () {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      // The stored id decodes through the task schema so a corrupt value fails
      // as a typed parse error, not a `ScheduledTaskId.make` defect.
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      runCount: row.run_count,
      ...(webhook === undefined ? {} : { webhook }),
      gateScript: row.gate_script,
    });
  }).pipe(
    Effect.mapError((cause) => {
      // The typed diagnostic can only carry an id that itself decodes; a
      // corrupt stored id is omitted rather than re-thrown as a defect.
      const taskId = decodeTaskId(row.task_id);
      return taskError("Could not decode schedule task row.", {
        ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
        cause,
      });
    }),
  );

/** Select poll candidates before decoding their schedules or other JSON payloads. */
export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `;
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      // next_run_at is a freeform string at the schema level; a stored value
      // that cannot parse as a DateTime would defect the poll below, so the
      // row is skipped here like any other corrupt row.
      if (task.nextRunAt === null || Option.isSome(DateTime.make(task.nextRunAt))) {
        tasks.push(task);
      } else {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto.Crypto;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const runGateScript = yield* ScheduledTaskGateRunner;
    const pollConcurrency = Math.max(1, Math.floor(yield* ScheduledTaskPollConcurrency));
    const runTimeoutMs = Math.max(1, Math.floor(yield* ScheduledTaskRunTimeoutMs));
    const dispatchRetryPolicy = yield* ScheduledTaskDispatchRetryPolicy;
    const defaultTimeZone = yield* ScheduledTaskDefaultTimeZone;
    const activation = yield* ServerActivation;
    // Ensure internal server-only persistence tables exist (schedule metadata,
    // durable webhook dispatch queue, active run tracking for restart recovery).
    yield* ensureScheduledTaskInternalTables(sql).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not initialize scheduled task internal tables", { cause }),
      ),
    );
    // Detached from individual requests/ticks so tracked runs and
    // webhook deliveries outlive their trigger while still stopping on shutdown.
    const serviceScope = yield* Effect.scope;
    // Webhook deliveries for one task dispatch in arrival order rather than
    // being dropped while an earlier delivery is still dispatching.
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Keyed by task id and creation time, so deliveries of a deleted task that
    // finish late release their own count, never a recreated task's.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const activeWebhookDeliveryIds = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedSigWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDirectReplayCache = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    const activeTrackingFibers = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, Fiber.Fiber<void, never>>
    >(new Map());
    const startupRecoveryDone = yield* Deferred.make<void>();
    // Sliding(1) coalesces the dirty-signal: every notification triggers a
    // full list() re-emit anyway, so a slow subscriber only ever needs the
    // latest signal — an unbounded backlog would just grow memory.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const notifyChanged = PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);

    const loadScheduleMetadata = (id: ScheduledTaskId) =>
      sql<ScheduleMetadataRow>`
        SELECT task_id, time_zone, cron_expression
        FROM scheduled_task_schedule_metadata
        WHERE task_id = ${id}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows[0]),
        Effect.orElseSucceed(() => undefined),
      );

    const effectiveScheduleForTask = (
      task: Pick<ScheduledTask, "id" | "schedule">,
    ): Effect.Effect<ExtendedScheduledTaskSchedule> =>
      loadScheduleMetadata(task.id).pipe(
        Effect.map((meta) => applyScheduleMetadata(task.schedule, meta, defaultTimeZone)),
      );

    const computeNextRunAt = (
      task: Pick<ScheduledTask, "id" | "enabled" | "schedule">,
      from: DateTime.DateTime,
    ): Effect.Effect<string | null> =>
      task.enabled
        ? effectiveScheduleForTask(task).pipe(
            Effect.map((effective) => nextRunAt(task, from, effective, defaultTimeZone)),
          )
        : Effect.succeed(null);

    const persistActiveRun = (input: {
      readonly taskId: ScheduledTaskId;
      readonly threadId: ThreadId;
      readonly runId: RunId | undefined;
      readonly startedAtIso: string;
    }) =>
      sql`
        INSERT INTO scheduled_task_active_runs (task_id, thread_id, run_id, started_at)
        VALUES (${input.taskId}, ${input.threadId}, ${input.runId ?? null}, ${input.startedAtIso})
        ON CONFLICT (task_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          started_at = excluded.started_at
      `.pipe(Effect.ignore);

    const clearActiveRun = (taskId: ScheduledTaskId, startedAtIso?: string) =>
      (startedAtIso === undefined
        ? sql`DELETE FROM scheduled_task_active_runs WHERE task_id = ${taskId}`
        : sql`
            DELETE FROM scheduled_task_active_runs
            WHERE task_id = ${taskId} AND started_at = ${startedAtIso}
          `
      ).pipe(Effect.ignore);

    const deletePendingWebhookDispatch = (deliveryId: string) =>
      sql`
        DELETE FROM scheduled_task_webhook_pending_dispatches
        WHERE delivery_id = ${deliveryId}
      `.pipe(Effect.ignore);

    const selectAllRows = () => sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret,
        gate_script
      FROM scheduled_tasks
      ORDER BY updated_at DESC, task_id ASC
    `;

    // Strict decode for the API surface: a corrupt row is a visible error.
    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(rows, (row) => decodeRow(row, origin), { concurrency: 1 });
    });

    const getRows = (id: ScheduledTaskId) => sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret,
        gate_script
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `;

    /** Load a task, returning `null` when it does not exist; real load/decode failures propagate. */
    const findTask = Effect.fn("ScheduledTaskService.findTask")(function* (id: ScheduledTaskId) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return yield* decodeRow(row, yield* readWebhookOrigin);
    });

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = crypto.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run-state columns (last_run_*, run_count) are intentionally absent from
    // the conflict clause: they are owned by the run transitions below, and a
    // concurrent settings save must not overwrite an in-flight increment.
    // Check existence in the write itself so an edit cannot undo a deletion
    // that landed after upsert loaded the previous task.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        /** False when the save carried no new secret, so a concurrent change survives. */
        readonly secretChanged: boolean;
      },
      /** False when gateScript was omitted (e.g. MCP update), so the stored user gate script survives. */
      gateScriptChanged: boolean,
    ) =>
      sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          webhook_token,
          webhook_secret,
          gate_script
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${webhook.token},
          ${webhook.secret},
          ${task.gateScript ?? null}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          thread_id = excluded.thread_id,
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          creation_source = excluded.creation_source,
          updated_at = excluded.updated_at,
          next_run_at = excluded.next_run_at,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END,
          gate_script = CASE
            WHEN ${gateScriptChanged ? 1 : 0} = 1 THEN excluded.gate_script
            ELSE scheduled_tasks.gate_script
          END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM scheduled_task_webhook_pending_dispatches WHERE task_id = ${id}`;
            yield* sql`DELETE FROM scheduled_task_active_runs WHERE task_id = ${id}`;
            yield* sql`DELETE FROM scheduled_task_schedule_metadata WHERE task_id = ${id}`;
            yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`;
            yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    // Run-state transitions use targeted UPDATEs (never the full-row upsert) so
    // a completing run cannot resurrect a deleted task or clobber concurrent
    // edits to the task definition.
    const markRunning = (id: ScheduledTaskId, startedAtIso: string) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_status = 'running',
            last_run_error = NULL
        WHERE task_id = ${id}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
        // A task deleted after the re-read must not be dispatched from the stale snapshot.
        Effect.flatMap((rows) =>
          rows.length > 0 ? Effect.void : taskError("Schedule task not found.", { taskId: id }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "skipped" | "failed";
      readonly error: string | null;
      readonly startedAtIso: string;
      readonly incrementRunCount?: boolean;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            run_count = run_count + ${input.incrementRunCount === false ? 0 : 1}
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    const resolveGateCwd = (task: ScheduledTask) =>
      Effect.gen(function* () {
        if (task.workspaceStrategy.type === "existing_worktree") {
          return task.workspaceStrategy.worktreePath;
        }
        const rows = yield* sql<{ readonly workspace_root: string }>`
          SELECT workspace_root
          FROM projection_projects
          WHERE project_id = ${task.projectId}
          LIMIT 1
        `.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly workspace_root: string }>),
        );
        return rows[0]?.workspace_root;
      });

    // Best-effort escape hatch: if anything fails between markRunning and
    // markCompleted, write a full terminal record so runDueTasks neither skips
    // the task forever (it filters out 'running' rows) nor re-fires it
    // immediately: the dispatch may already have gone out, so next_run_at must
    // advance and run_count must count the attempt.
    const releaseStuckRun = (task: ScheduledTask, message: string) =>
      Effect.gen(function* () {
        const now = yield* localNow;
        // Compute the next occurrence from the current row so a schedule
        // edited while the run was in flight is honoured; fall back to the
        // run's snapshot only if the re-read itself fails.
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) {
          yield* clearActiveRun(task.id);
          return; // deleted — nothing to release
        }
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        const next = yield* computeNextRunAt(source, now);
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              next_run_at = ${next},
              updated_at = ${iso(now)},
              run_count = run_count + 1
          WHERE task_id = ${task.id} AND last_run_status = 'running'
        `;
        yield* clearActiveRun(task.id);
        yield* notifyChanged;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not release stuck schedule task run", {
            taskId: task.id,
            cause,
          }),
        ),
      );

    const recordRunOutcome = (input: {
      readonly taskSnapshot: ScheduledTask;
      readonly startedAtIso: string;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
    }) =>
      Effect.gen(function* () {
        const completedAt = yield* localNow;
        // Re-read the task so the next run is computed from the schedule as it
        // is *now* (the user may have edited or deleted it while we ran).
        const current = yield* findTask(input.taskSnapshot.id);
        const scheduleSource = current ?? input.taskSnapshot;
        const next = yield* computeNextRunAt(scheduleSource, completedAt);
        const completed: ScheduledTask = {
          ...scheduleSource,
          updatedAt: iso(completedAt),
          lastRunAt: input.startedAtIso,
          nextRunAt: next,
          lastRunStatus: input.status,
          lastRunError: input.error,
          runCount: scheduleSource.runCount + 1,
        };
        if (current !== null) {
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          yield* markCompleted({
            id: input.taskSnapshot.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: input.status,
            error: input.error,
            startedAtIso: input.startedAtIso,
          });
          yield* notifyChanged;
        }
        yield* clearActiveRun(input.taskSnapshot.id, input.startedAtIso);
        return completed;
      });

    const hasPendingRestartContinuationEffect = (threadId: ThreadId) =>
      sql<{ readonly effect_id: string }>`
        SELECT effect_id
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND effect_type = 'provider-runtime.continue'
          AND status IN ('pending', 'running')
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => false),
      );

    const extractRestartContinuationOfRunId = (payloadJson: string): string | undefined => {
      try {
        const parsed = JSON.parse(payloadJson) as { readonly restartContinuationOfRunId?: unknown };
        return typeof parsed.restartContinuationOfRunId === "string"
          ? parsed.restartContinuationOfRunId
          : undefined;
      } catch {
        return undefined;
      }
    };

    const findActiveThreadRunId = (threadId: ThreadId) =>
      sql<{ readonly run_id: string }>`
        SELECT run_id
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ORDER BY ordinal DESC
        LIMIT 1
      `.pipe(
        Effect.map((rows) =>
          rows[0]?.run_id === undefined ? undefined : RunId.make(rows[0].run_id),
        ),
        Effect.orElseSucceed(() => undefined as RunId | undefined),
      );

    // Continuation-aware lookup matching explicit `restartContinuationOfRunId`, active
    // runs distinct from `priorRunId`, or any newer-ordinal run (including fast-completing
    // continuations that already reached a terminal status before the poll fired).
    const findRestartContinuationRunId = (threadId: ThreadId, priorRunId: RunId | undefined) =>
      sql<{
        readonly run_id: string;
        readonly ordinal: number;
        readonly status: string;
        readonly payload_json: string;
      }>`
        SELECT run_id, ordinal, status, payload_json
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
        ORDER BY ordinal ASC
      `.pipe(
        Effect.map((rows) => {
          const parsed = rows.map((row) => ({
            runId: RunId.make(row.run_id),
            ordinal: row.ordinal,
            status: row.status,
            continuationOf: extractRestartContinuationOfRunId(row.payload_json),
          }));
          if (priorRunId !== undefined) {
            const explicit = parsed.findLast((row) => row.continuationOf === priorRunId);
            if (explicit !== undefined) return explicit.runId;
          }
          const active = parsed.findLast(
            (row) =>
              row.runId !== priorRunId &&
              (row.status === "queued" ||
                row.status === "preparing" ||
                row.status === "starting" ||
                row.status === "running" ||
                row.status === "waiting"),
          );
          if (active !== undefined) return active.runId;
          if (priorRunId !== undefined) {
            const prior = parsed.find((row) => row.runId === priorRunId);
            if (prior !== undefined) {
              const newer = parsed.findLast(
                (row) => row.runId !== priorRunId && row.ordinal > prior.ordinal,
              );
              if (newer !== undefined) return newer.runId;
            }
          }
          return undefined;
        }),
        Effect.orElseSucceed(() => undefined as RunId | undefined),
      );

    const startRunCompletionTracker = (input: {
      readonly taskSnapshot: ScheduledTask;
      readonly startedAtIso: string;
      readonly fireKey: string;
      readonly threadId: ThreadId;
      readonly runId: RunId | undefined;
      readonly awaitRestartContinuationEffect?: boolean;
      readonly onCleanup?: Effect.Effect<void>;
    }) =>
      Effect.gen(function* () {
        yield* persistActiveRun({
          taskId: input.taskSnapshot.id,
          threadId: input.threadId,
          runId: input.runId,
          startedAtIso: input.startedAtIso,
        });
        const fiberSlot = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
        const cleanup = Effect.gen(function* () {
          const self = yield* Ref.get(fiberSlot);
          if (self !== null) {
            yield* Ref.update(activeTrackingFibers, (fibers) => {
              if (fibers.get(input.taskSnapshot.id) !== self) return fibers;
              const next = new Map(fibers);
              next.delete(input.taskSnapshot.id);
              return next;
            });
          }
          yield* Ref.update(activeRuns, (active) => {
            const next = new Set(active);
            next.delete(input.taskSnapshot.id);
            return next;
          });
          if (input.onCleanup !== undefined) {
            yield* input.onCleanup.pipe(Effect.catchCause(() => Effect.void));
          }
        });

        const trackToCompletion = Effect.gen(function* () {
          const deadlineMs = DateTime.toEpochMillis(yield* localNow) + runTimeoutMs;
          let targetRunId = input.runId;

          if (input.awaitRestartContinuationEffect === true) {
            // Wait until the queued `provider-runtime.continue` effect settles
            // (creating the continuation run) before waiting on `waitForThread`,
            // so we don't immediately observe the prior cancelled run.
            while (yield* hasPendingRestartContinuationEffect(input.threadId)) {
              const remainingMs = deadlineMs - DateTime.toEpochMillis(yield* localNow);
              if (remainingMs <= 0) break;
              yield* Effect.sleep(Duration.millis(Math.min(250, remainingMs)));
            }
            const resumedRunId = yield* findRestartContinuationRunId(input.threadId, input.runId);
            if (resumedRunId !== undefined) {
              targetRunId = resumedRunId;
            }
          }

          while (true) {
            const remainingMs = deadlineMs - DateTime.toEpochMillis(yield* localNow);
            if (remainingMs <= 0) {
              yield* threadManagement
                .interruptThread({
                  projectId: input.taskSnapshot.projectId,
                  commandId: CommandId.make(`scheduled-task-timeout:${input.fireKey}`),
                  threadId: input.threadId,
                  ...(targetRunId === undefined ? {} : { runId: targetRunId }),
                  reason: "Scheduled task execution timed out.",
                })
                .pipe(Effect.catchCause(() => Effect.void));
              yield* recordRunOutcome({
                taskSnapshot: input.taskSnapshot,
                startedAtIso: input.startedAtIso,
                status: "failed",
                error: `Scheduled run timed out after ${Math.max(1, Math.round(runTimeoutMs / 1000))}s.`,
              });
              return;
            }
            const sliceMs = Math.min(SCHEDULED_TASK_WAIT_SLICE_MS, remainingMs);
            const waitExit = yield* Effect.exit(
              threadManagement
                .waitForThread({
                  projectId: input.taskSnapshot.projectId,
                  threadId: input.threadId,
                  ...(targetRunId === undefined ? {} : { runId: targetRunId }),
                  timeoutMs: sliceMs,
                })
                .pipe(Effect.timeoutOption(Duration.millis(remainingMs))),
            );
            if (Exit.isFailure(waitExit)) {
              if (Cause.hasInterruptsOnly(waitExit.cause)) {
                return;
              }
              yield* recordRunOutcome({
                taskSnapshot: input.taskSnapshot,
                startedAtIso: input.startedAtIso,
                status: "failed",
                error: errorMessage(waitExit.cause),
              });
              return;
            }
            if (Option.isNone(waitExit.value)) {
              yield* threadManagement
                .interruptThread({
                  projectId: input.taskSnapshot.projectId,
                  commandId: CommandId.make(`scheduled-task-timeout:${input.fireKey}`),
                  threadId: input.threadId,
                  ...(targetRunId === undefined ? {} : { runId: targetRunId }),
                  reason: "Scheduled task execution timed out.",
                })
                .pipe(Effect.catchCause(() => Effect.void));
              yield* recordRunOutcome({
                taskSnapshot: input.taskSnapshot,
                startedAtIso: input.startedAtIso,
                status: "failed",
                error: `Scheduled run timed out after ${Math.max(1, Math.round(runTimeoutMs / 1000))}s.`,
              });
              return;
            }
            const result = waitExit.value.value;
            if (result.timedOut) continue;
            const runStatus = result.run?.status;
            if (runStatus === "completed") {
              yield* recordRunOutcome({
                taskSnapshot: input.taskSnapshot,
                startedAtIso: input.startedAtIso,
                status: "succeeded",
                error: null,
              });
            } else {
              yield* recordRunOutcome({
                taskSnapshot: input.taskSnapshot,
                startedAtIso: input.startedAtIso,
                status: "failed",
                error: `Scheduled run ended with status ${runStatus ?? "unknown"}.`,
              });
            }
            return;
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : releaseStuckRun(input.taskSnapshot, errorMessage(cause)),
          ),
          Effect.ensuring(cleanup),
        );

        const fiber = yield* Effect.forkIn(trackToCompletion, serviceScope);
        yield* Ref.set(fiberSlot, fiber);
        yield* Ref.update(activeTrackingFibers, (fibers) =>
          new Map(fibers).set(input.taskSnapshot.id, fiber),
        );
        return fiber;
      });

    const runTaskInternal = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: Pick<ScheduledTask, "id" | "createdAt"> & Partial<ScheduledTask>,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: { readonly deliveryId: string; readonly prompt: string },
    ) {
      const reserved = yield* Ref.modify(activeRuns, (active) => {
        if (active.has(task.id)) return [false, active] as const;
        const next = new Set(active);
        next.add(task.id);
        return [true, next] as const;
      });
      if (!reserved) {
        if (trigger !== "scheduled") {
          return yield* taskError("Schedule task is already running.", { taskId: task.id });
        }
        return {
          completed: task as ScheduledTask,
          trackingFiber: null as Fiber.Fiber<void, never> | null,
        } as const;
      }

      return yield* Effect.gen(function* () {
        const startedAt = yield* localNow;
        const startedAtIso = iso(startedAt);

        // The in-memory snapshot may be stale: re-read before touching run
        // state. The task may have been deleted, paused, or postponed since
        // the poll loaded it — none of those may fire.
        const active = yield* findTask(task.id);
        if (active === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          // A manual run on a just-deleted task must fail loudly, not report
          // a successful run that never dispatched.
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { completed: task as ScheduledTask, trackingFiber: null } as const;
        }
        // A next_run_at corrupted between the poll read and this re-read must
        // not defect the poll; an unparseable value is treated as not due.
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt))
        ) {
          return { completed: active, trackingFiber: null } as const;
        }
        // A queued delivery must not run a task that was paused, deleted and
        // recreated under the same id, or switched to another trigger while
        // it waited for its turn.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : !active.enabled
                  ? "The task was paused before this delivery ran."
                  : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        yield* markRunning(active.id, startedAtIso);
        yield* notifyChanged;

        // User-configured 0-token pre-check gate script runs only for scheduled
        // triggers. Manual "Run now" and webhooks bypass the gate.
        const gateScript = active.gateScript ?? null;
        if (trigger === "scheduled" && gateScript !== null) {
          const gateCwd = yield* resolveGateCwd(active);
          const gateOutcome = yield* runGateScript({
            script: gateScript,
            cwd: gateCwd,
            timeoutMs: SCHEDULED_TASK_GATE_TIMEOUT_MS,
          });
          if (gateOutcome._tag !== "passed") {
            const completedAt = yield* localNow;
            const lastRunStatus =
              gateOutcome._tag === "skipped" ? ("skipped" as const) : ("failed" as const);
            const lastRunError =
              gateOutcome._tag === "skipped"
                ? null
                : gateOutcome._tag === "timed_out"
                  ? "Gate script timed out after 60s."
                  : `Gate script failed: ${gateOutcome.message}`;
            if (gateOutcome._tag === "skipped") {
              yield* Effect.logInfo("Skipping scheduled task run: gate script exited non-zero", {
                taskId: active.id,
                exitCode: gateOutcome.exitCode,
                signal: gateOutcome.signal,
              });
            } else {
              yield* Effect.logWarning("Skipping scheduled task run: gate script did not pass", {
                taskId: active.id,
                outcome: gateOutcome._tag,
                error: lastRunError,
              });
            }
            const current = yield* findTask(task.id);
            const scheduleSource = current ?? active;
            const next = yield* computeNextRunAt(scheduleSource, completedAt);
            const completed: ScheduledTask = {
              ...scheduleSource,
              updatedAt: iso(completedAt),
              lastRunAt: startedAtIso,
              nextRunAt: next,
              lastRunStatus,
              lastRunError,
              runCount: scheduleSource.runCount,
            };
            if (current !== null) {
              yield* markCompleted({
                id: task.id,
                completedAtIso: completed.updatedAt,
                nextRunAtIso: completed.nextRunAt,
                status: lastRunStatus,
                error: lastRunError,
                startedAtIso,
                incrementRunCount: false,
              });
              yield* notifyChanged;
            }
            return { completed, trackingFiber: null } as const;
          }
        }

        // A webhook run is keyed by its delivery so the same delivery can
        // never dispatch twice.
        const fireKey =
          webhook === undefined
            ? `${active.id}:${DateTime.toEpochMillis(startedAt)}:${trigger}`
            : `${active.id}:webhook:${webhook.deliveryId}`;
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
        // Dispatch from the fresh row so prompt/model/binding edits made
        // after the poll read are honoured. A webhook prompt was rendered
        // from the row when the request arrived.
        const prompt = webhook?.prompt ?? active.prompt;

        const dispatchWithTransientRetry = <A, E>(
          effect: Effect.Effect<A, E>,
        ): Effect.Effect<Exit.Exit<A, E>> =>
          Effect.gen(function* () {
            const maxAttempts = Math.max(1, Math.floor(dispatchRetryPolicy.maxAttempts));
            let attempt = 1;
            while (true) {
              const exit = yield* Effect.exit(effect);
              if (Exit.isSuccess(exit)) return exit;
              if (
                attempt >= maxAttempts ||
                Cause.hasInterruptsOnly(exit.cause) ||
                Cause.hasDies(exit.cause)
              ) {
                return exit;
              }
              const squashed = Cause.squash(exit.cause);
              if (isNonRetryableDispatchError(squashed)) {
                return exit;
              }
              const delayMs = computeScheduledDispatchRetryDelayMs(attempt, dispatchRetryPolicy);
              yield* Effect.logWarning("Scheduled task dispatch failed transiently; retrying", {
                taskId: active.id,
                attempt,
                maxAttempts,
                delayMs,
                error: errorMessage(exit.cause),
              });
              yield* Effect.sleep(Duration.millis(delayMs));
              attempt += 1;
            }
          });

        // Effect.exit (not Effect.result) so defects and interruptions in the
        // dispatch are also captured and recorded as a failed run instead of
        // aborting before markCompleted. Bounded full-jitter transient retry
        // prevents a 1-second blip from skipping an entire 24-hour cycle.
        const dispatchOutcome =
          active.threadId === null
            ? yield* dispatchWithTransientRetry(
                threadLaunch.launch({
                  commandId,
                  projectId: active.projectId,
                  title: active.title,
                  modelSelection: active.modelSelection,
                  runtimeMode: active.runtimeMode,
                  interactionMode: active.interactionMode,
                  workspaceStrategy: active.workspaceStrategy,
                  initialMessage: {
                    messageId,
                    scheduledTaskId: active.id,
                    text: prompt,
                    attachments: [],
                  },
                  createdBy: active.createdBy,
                  creationSource: active.creationSource,
                }),
              ).pipe(
                Effect.map((exit) =>
                  Exit.isSuccess(exit)
                    ? {
                        _tag: "dispatched" as const,
                        target: extractLaunchedRunTarget(exit.value),
                      }
                    : { _tag: "failed" as const, cause: exit.cause },
                ),
              )
            : yield* dispatchWithTransientRetry(
                threadManagement.sendToThread({
                  projectId: active.projectId,
                  commandId,
                  threadId: ThreadId.make(active.threadId),
                  messageId,
                  scheduledTaskId: active.id,
                  text: prompt,
                  attachments: [],
                  modelSelection: active.modelSelection,
                  // Scheduled prompts must not interrupt tools in the bound thread.
                  mode: "queue",
                  createdBy: active.createdBy,
                  creationSource: active.creationSource,
                }),
              ).pipe(
                Effect.map((exit) =>
                  Exit.isSuccess(exit)
                    ? {
                        _tag: "dispatched" as const,
                        target: {
                          threadId: ThreadId.make(active.threadId!),
                          runId: exit.value?.run?.id,
                        },
                      }
                    : { _tag: "failed" as const, cause: exit.cause },
                ),
              );

        if (dispatchOutcome._tag === "failed") {
          const failureCause: Cause.Cause<unknown> = dispatchOutcome.cause;
          // If a webhook runner was interrupted during shutdown mid-launch,
          // rethrow the interrupt without marking the durable delivery failed
          // so startup recovery replays it cleanly with the same commandId.
          if (webhook !== undefined && Cause.hasInterruptsOnly(failureCause)) {
            return yield* Effect.interrupt;
          }
          return {
            completed: yield* recordRunOutcome({
              taskSnapshot: active,
              startedAtIso,
              status: "failed",
              error: errorMessage(failureCause),
            }),
            trackingFiber: null,
          } as const;
        }

        // For ANY trigger (`scheduled`, `manual`, `webhook`) with a real launched
        // or bound thread, keep `activeRuns` and `last_run_status = 'running'` held
        // until the agent turn actually settles so overlapping cycles cannot
        // double-launch and `last_run_status` reflects true execution outcome.
        const trackTarget = dispatchOutcome.target;
        if (trackTarget !== null) {
          const trackingFiber = yield* startRunCompletionTracker({
            taskSnapshot: active,
            startedAtIso,
            fireKey,
            threadId: trackTarget.threadId,
            runId: trackTarget.runId,
          });
          return {
            completed: {
              ...active,
              updatedAt: startedAtIso,
              lastRunAt: startedAtIso,
              lastRunStatus: "running" as const,
              lastRunError: null,
            },
            trackingFiber,
          } as const;
        }

        return {
          completed: yield* recordRunOutcome({
            taskSnapshot: active,
            startedAtIso,
            status: "succeeded",
            error: null,
          }),
          trackingFiber: null,
        } as const;
      }).pipe(
        Effect.flatMap((result) =>
          (result.trackingFiber !== null
            ? Effect.void
            : Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
          ).pipe(Effect.as(result)),
        ),
        Effect.onError((cause) =>
          (webhook !== undefined && Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : releaseStuckRun(task as ScheduledTask, errorMessage(cause))
          ).pipe(
            Effect.andThen(
              Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              }),
            ),
          ),
        ),
      );
    });

    const runTask = (task: ScheduledTask, trigger: "scheduled" | "manual") =>
      runTaskInternal(task, trigger).pipe(Effect.map((result) => result.completed));

    // A due fixed-time or cron run that is long past its slot (server was off or
    // asleep) is skipped and re-aimed at its next occurrence, not fired late.
    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
    ) {
      const next = yield* computeNextRunAt(task, now);
      yield* Effect.logInfo("Skipping missed schedule task run", {
        taskId: task.id,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
        WHERE task_id = ${task.id}
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      yield* notifyChanged;
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks")(function* () {
      yield* Deferred.await(startupRecoveryDone);
      const now = yield* localNow;
      const tasks = yield* listDueTasks(now).pipe(
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );
      const due = tasks.flatMap((task) =>
        task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
      );
      yield* Effect.forEach(
        due,
        ({ task, dueAt }) =>
          Effect.gen(function* () {
            const effectiveSchedule = yield* effectiveScheduleForTask(task);
            if (
              isMissedFixedTimeRun(
                effectiveSchedule,
                dueAt,
                now,
                defaultTimeZone === undefined ? undefined : { timeZone: defaultTimeZone },
              )
            ) {
              yield* rescheduleMissedRun(task, now);
            } else {
              yield* runTask(task, "scheduled");
            }
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
            ),
          ),
        { concurrency: pollConcurrency, discard: true },
      );
    });

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({ tasks })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before taking the snapshot so a change landing between
          // the two is buffered by the subscription rather than dropped.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const upsert: ScheduledTaskService["Service"]["upsert"] = (input) =>
      Effect.gen(function* () {
        const now = yield* localNow;
        const uuid =
          input.commandId === undefined
            ? yield* crypto.randomUUIDv4.pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
            : null;
        const id =
          input.id ??
          ScheduledTaskId.make(
            input.commandId ? `scheduled-task:${input.commandId}` : `scheduled-task:${uuid}`,
          );
        // Look up by the *resolved* id so idempotent creates (commandId replays)
        // keep their run history, and so real load failures propagate instead
        // of silently resetting an existing row.
        const existingTask = yield* findTask(id);
        // Keep the existing next_run_at when the schedule itself is untouched:
        // editing a title or prompt must not postpone (or resurrect) a due
        // run — only schedule/enabled changes restart the clock.
        const schedule: ScheduledTask["schedule"] =
          input.schedule.type === "webhook"
            ? {
                type: "webhook",
                signature:
                  input.schedule.signature == null
                    ? null
                    : {
                        header: input.schedule.signature.header.toLowerCase(),
                        encoding: input.schedule.signature.encoding,
                        prefix: input.schedule.signature.prefix,
                      },
                maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              }
            : input.schedule;
        const webhook =
          input.schedule.type === "webhook"
            ? yield* Effect.gen(function* () {
                const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
                // Saving a webhook task keeps its URL; only rotate changes it.
                const token = existing?.token ?? (yield* newWebhookToken);
                const signature =
                  input.schedule.type === "webhook" ? input.schedule.signature : null;
                // A secretRef is a value the user entered for an agent; this
                // save consumes it, so it cannot be used again. A replay of a
                // save that already used it keeps the secret that save stored.
                const replay = input.commandId !== undefined && existing?.secret != null;
                const fromRef =
                  signature?.secretRef === undefined
                    ? undefined
                    : yield* secretRequests
                        .consume({ ref: signature.secretRef, projectId: input.projectId })
                        .pipe(
                          Effect.catch((error) =>
                            replay
                              ? Effect.succeed(undefined)
                              : Effect.fail(taskError(error.message, { taskId: id })),
                          ),
                        );
                // A ref, when given, is the only source: a plain secret sent
                // alongside it must not replace what a replayed save stored.
                const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
                const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
                const secretChanged =
                  signature == null || provided !== undefined || existing === null;
                if (signature != null && secret === null) {
                  return yield* taskError("A webhook signature check needs a signing secret.", {
                    taskId: id,
                  });
                }
                return { token, secret, secretChanged };
              })
            : { token: null, secret: null, secretChanged: true };
        if (input.creationSource === "mcp" && input.gateScript !== undefined) {
          return yield* taskError("Agents cannot configure gate scripts.", { taskId: id });
        }
        const gateScriptChanged = input.creationSource !== "mcp" && input.gateScript !== undefined;
        const gateScript = gateScriptChanged
          ? (input.gateScript ?? null)
          : (existingTask?.gateScript ?? null);
        const scheduleUnchanged =
          existingTask !== null &&
          existingTask.enabled === input.enabled &&
          isSameSchedule(existingTask.schedule, schedule);
        const computedNextRunAt = scheduleUnchanged
          ? existingTask.nextRunAt
          : yield* computeNextRunAt({ id, enabled: input.enabled, schedule }, now);
        const task: ScheduledTask = {
          id,
          title: input.title,
          prompt: input.prompt,
          enabled: input.enabled,
          schedule,
          projectId: input.projectId,
          threadId: input.threadId ?? null,
          workspaceStrategy: input.workspaceStrategy,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          createdBy: existingTask?.createdBy ?? input.createdBy ?? "user",
          creationSource: input.creationSource ?? "web",
          createdAt: existingTask?.createdAt ?? iso(now),
          updatedAt: iso(now),
          nextRunAt: computedNextRunAt,
          lastRunAt: existingTask?.lastRunAt ?? null,
          lastRunStatus: existingTask?.lastRunStatus ?? "never",
          lastRunError: existingTask?.lastRunError ?? null,
          runCount: existingTask?.runCount ?? 0,
          gateScript,
        };
        yield* saveTask(task, input.requireExisting === true, webhook, gateScriptChanged);
        yield* notifyChanged;
        return { task: (yield* findTask(id)) ?? task };
      });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = (input) =>
      Effect.gen(function* () {
        const existing = yield* loadTask(input.id);
        if (existing.enabled === input.enabled) return { task: existing };
        const now = yield* localNow;
        const next = yield* computeNextRunAt(
          { id: existing.id, enabled: input.enabled, schedule: existing.schedule },
          now,
        );
        // RETURNING so a task deleted between the load and this UPDATE is a
        // visible not-found error, not a false success.
        const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = ${next},
              updated_at = ${iso(now)}
          WHERE task_id = ${input.id}
          RETURNING task_id
        `.pipe(
          Effect.mapError((cause) =>
            taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
        if (updated.length === 0) {
          return yield* taskError("Schedule task not found.", { taskId: input.id });
        }
        yield* notifyChanged;
        return {
          task: { ...existing, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
        };
      });

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input) =>
      Effect.gen(function* () {
        const activeTracker = yield* Ref.modify(activeTrackingFibers, (fibers) => {
          const existing = fibers.get(input.id);
          if (existing === undefined) return [undefined, fibers] as const;
          const next = new Map(fibers);
          next.delete(input.id);
          return [existing, next] as const;
        });
        if (activeTracker !== undefined) {
          yield* Fiber.interrupt(activeTracker);
        }
        yield* Ref.update(activeRuns, (active) => {
          if (!active.has(input.id)) return active;
          const next = new Set(active);
          next.delete(input.id);
          return next;
        });
        yield* deleteRow(input.id);
        yield* Effect.all([
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(input.id);
            return next;
          }),
          Ref.update(webhookRejectedSigWindows, (windows) => {
            const next = new Map(windows);
            next.delete(input.id);
            return next;
          }),
          Ref.update(webhookDirectReplayCache, (cache) => {
            const prefix = `${input.id}\u0000`;
            const next = new Map<string, number>();
            for (const [key, expiresAt] of cache) {
              if (!key.startsWith(prefix)) next.set(key, expiresAt);
            }
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(input.id);
            return next;
          }),
        ]);
        yield* notifyChanged;
        return { id: input.id };
      });

    const runNow: ScheduledTaskService["Service"]["runNow"] = (input: ScheduledTaskRunNowInput) =>
      Effect.gen(function* () {
        const task = yield* loadTask(input.id);
        if (task.schedule.type === "webhook") {
          // There is no request to render the prompt from.
          return yield* taskError("Webhook tasks run when their URL receives a request.", {
            taskId: input.id,
          });
        }
        const next = yield* runTask(task, "manual").pipe(
          Effect.mapError((cause) =>
            taskError("Could not run schedule task.", { taskId: input.id, cause }),
          ),
        );
        return { task: next };
      });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = (input) =>
      Effect.gen(function* () {
        const task = yield* loadTask(input.id);
        if (task.schedule.type !== "webhook") {
          return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
        }
        const token = yield* newWebhookToken;
        const now = yield* localNow;
        // Matching created_at keeps a rotation from landing on a task deleted
        // and recreated under the same id since it was loaded.
        const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
          Effect.mapError((cause) =>
            taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
          ),
        );
        if (updated.length === 0) {
          return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
        }
        yield* notifyChanged;
        return { task: yield* loadTask(input.id) };
      });

    const deliveryHeaders = (row: WebhookDeliveryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliveryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliveryRow>`
        SELECT * FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        Effect.map((rows) => ({ deliveries: rows.map(decodeDeliverySummary) })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = (input) =>
      Effect.gen(function* () {
        const rows = yield* sql<WebhookDeliveryRow>`
          SELECT * FROM scheduled_task_webhook_deliveries
          WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
          Effect.mapError((cause) =>
            taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
          ),
        );
        const row = rows[0];
        if (row === undefined) {
          return yield* taskError("Webhook delivery not found.", { taskId: input.id });
        }
        return {
          delivery: {
            ...decodeDeliverySummary(row),
            query: row.query,
            headers: deliveryHeaders(row),
            body: row.body,
            bodyTruncated: row.body_truncated === 1,
            renderedPrompt: row.rendered_prompt,
          },
        };
      });

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
      /** When set, persists the durable pending webhook dispatch atomically in the same transaction. */
      readonly durablePendingDispatch?: {
        readonly taskCreatedAt: string;
        readonly renderedPrompt: string;
        readonly enqueuedAt: string;
      };
    }) => {
      const truncated = input.request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      const loggedBody = truncated
        ? new TextDecoder().decode(input.request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT))
        : input.request.bodyText;
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Conditional on the task existing, so a delivery racing a delete
            // cannot leave rows that a recreated task with the same id would show.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt?.slice(0, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT) ?? null},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            if (input.durablePendingDispatch !== undefined) {
              yield* sql`
                INSERT INTO scheduled_task_webhook_pending_dispatches (
                  delivery_id, task_id, task_created_at, rendered_prompt, enqueued_at, status
                )
                SELECT
                  ${input.id},
                  ${input.taskId},
                  ${input.durablePendingDispatch.taskCreatedAt},
                  ${input.durablePendingDispatch.renderedPrompt},
                  ${input.durablePendingDispatch.enqueuedAt},
                  'pending'
                WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
                ON CONFLICT (delivery_id) DO NOTHING
              `;
            }
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${input.taskId}
              AND delivery_id NOT IN (
                SELECT delivery_id FROM scheduled_task_webhook_deliveries
                WHERE task_id = ${input.taskId}
                -- rowid breaks timestamp ties in arrival order; delivery ids are random.
                ORDER BY received_at DESC, rowid DESC
                LIMIT ${WEBHOOK_DELIVERY_RETENTION}
              )
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql`
        UPDATE scheduled_task_webhook_deliveries
        SET outcome = 'dispatch_failed', error = ${message}
        WHERE delivery_id = ${deliveryId}
      `.pipe(Effect.ignore);

    /**
     * Sliding one-minute window counting only authenticated (or unsigned) requests,
     * so forged HMAC signatures cannot lock out legitimate webhook deliveries.
     */
    const takeRateSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookRateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((at) => nowMs - at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, nowMs], rejectedLogged: false }),
          ];
        },
      );

    /**
     * Separate lightweight log gate for invalid-signature floods so attackers cannot
     * spam the delivery log or exhaust the accepted-delivery rate-limit window.
     */
    const takeRejectedSigLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookRejectedSigWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, RateWindow>] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((at) => nowMs - at < 60_000);
          if (recent.length >= WEBHOOK_REJECTED_SIGNATURE_LOG_LIMIT_PER_MINUTE) {
            return [false, new Map(windows).set(id, { accepted: recent, rejectedLogged: true })];
          }
          return [
            true,
            new Map(windows).set(id, { accepted: [...recent, nowMs], rejectedLogged: false }),
          ];
        },
      );

    const claimDirectReplayKey = (
      taskId: ScheduledTaskId,
      key: string,
      nowMs: number,
      ttlMs: number,
    ) =>
      Ref.modify(
        webhookDirectReplayCache,
        (cache): readonly [boolean, ReadonlyMap<string, number>] => {
          const fullKey = `${taskId}\u0000${key}`;
          const existingExpiry = cache.get(fullKey);
          if (existingExpiry !== undefined && existingExpiry > nowMs) {
            return [false, cache];
          }
          const next = new Map<string, number>();
          for (const [k, expiry] of cache) {
            if (expiry > nowMs) next.set(k, expiry);
          }
          while (next.size >= WEBHOOK_DIRECT_REPLAY_CACHE_MAX_ENTRIES) {
            const oldest = next.keys().next().value;
            if (oldest === undefined) break;
            next.delete(oldest);
          }
          next.set(fullKey, nowMs + ttlMs);
          return [true, next];
        },
      );

    const releaseDirectReplayKey = (taskId: ScheduledTaskId, key: string) =>
      Ref.update(webhookDirectReplayCache, (cache) => {
        const fullKey = `${taskId}\u0000${key}`;
        if (!cache.has(fullKey)) return cache;
        const next = new Map(cache);
        next.delete(fullKey);
        return next;
      });

    const webhookPermit = (id: ScheduledTaskId) =>
      Effect.gen(function* () {
        const existing = (yield* Ref.get(webhookPermits)).get(id);
        if (existing !== undefined) return existing;
        const created = yield* Semaphore.make(1);
        return yield* Ref.modify(webhookPermits, (permits) => {
          const raced = permits.get(id);
          return raced === undefined
            ? [created, new Map(permits).set(id, created)]
            : [raced, permits];
        });
      });

    // serviceScope was captured at layer construction above.

    /**
     * Records one handled request on the span and in metrics. `outcome` is
     * finer than the result tag: it separates a full queue and an oversized
     * prompt from the rest, which is what an operator needs to act on.
     */
    const observeDelivery = (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) =>
      Effect.gen(function* () {
        const source = request.relayDeliveryId === undefined ? "direct" : "relay";
        yield* Effect.annotateCurrentSpan({
          "scheduled_task.webhook.outcome": outcome,
          "scheduled_task.webhook.source": source,
        });
        yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
        if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
          const heldMs = Math.max(
            0,
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
          );
          yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
          yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
        }
      });

    const forkWebhookDeliveryRunner = (input: {
      readonly taskSnapshot: Pick<ScheduledTask, "id" | "createdAt">;
      readonly deliveryId: string;
      readonly renderedPrompt: string;
      readonly releaseQueueSlot: Effect.Effect<void>;
    }) =>
      Effect.gen(function* () {
        const claimedActive = yield* Ref.modify(activeWebhookDeliveryIds, (ids) => {
          if (ids.has(input.deliveryId)) return [false, ids] as const;
          const next = new Set(ids);
          next.add(input.deliveryId);
          return [true, next] as const;
        });
        if (!claimedActive) {
          yield* input.releaseQueueSlot;
          return;
        }
        const releaseActiveId = Ref.update(activeWebhookDeliveryIds, (ids) => {
          if (!ids.has(input.deliveryId)) return ids;
          const next = new Set(ids);
          next.delete(input.deliveryId);
          return next;
        });
        const permit = yield* webhookPermit(input.taskSnapshot.id);
        const runOutcome = (outcome: "started" | "skipped" | "failed") =>
          Effect.all([
            Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
            Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
          ]);
        yield* runTaskInternal(input.taskSnapshot, "webhook", {
          deliveryId: input.deliveryId,
          prompt: input.renderedPrompt,
        }).pipe(
          Effect.flatMap(({ completed, trackingFiber }) =>
            Effect.gen(function* () {
              // Dispatch settled (either launched or failed non-interrupt): clear
              // the durable pending queue entry so future restarts do not re-dispatch.
              yield* deletePendingWebhookDispatch(input.deliveryId);
              if (completed.lastRunStatus === "failed") {
                yield* runOutcome("failed");
                yield* markDeliveryFailed(input.deliveryId, "The run failed to start.");
                return;
              }
              yield* runOutcome("started");
              // Hold the per-task permit until the tracked agent turn finishes so
              // queued burst deliveries execute in strict FIFO order without hitting
              // overlap errors and without racing scheduled/manual runs.
              if (trackingFiber !== null) {
                yield* Fiber.await(trackingFiber);
              }
            }),
          ),
          Effect.catchTags({
            WebhookDeliverySkipped: (skipped) =>
              deletePendingWebhookDispatch(input.deliveryId).pipe(
                Effect.andThen(runOutcome("skipped")),
                Effect.andThen(markDeliveryFailed(input.deliveryId, skipped.reason)),
              ),
          }),
          // The log is readable over RPC, so it gets a fixed reason; the
          // cause, which can carry request data, stays in the server log.
          // Pure interruptions (e.g. server shutdown) MUST NOT mark the delivery
          // failed or delete the durable pending row so restart replay recovers it.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : deletePendingWebhookDispatch(input.deliveryId).pipe(
                  Effect.andThen(
                    Effect.logWarning("Webhook dispatch failed", {
                      taskId: input.taskSnapshot.id,
                      cause,
                    }),
                  ),
                  Effect.andThen(runOutcome("failed")),
                  Effect.andThen(markDeliveryFailed(input.deliveryId, "The run failed to start.")),
                ),
          ),
          permit.withPermits(1),
          // Its own trace: the request that triggered it has already been answered.
          Effect.withSpan("ScheduledTaskService.runWebhookDelivery", {
            root: true,
            attributes: {
              "scheduled_task.id": input.taskSnapshot.id,
              "scheduled_task.webhook.delivery_id": input.deliveryId,
            },
          }),
          Effect.ensuring(releaseActiveId.pipe(Effect.andThen(input.releaseQueueSlot))),
          Effect.forkIn(serviceScope),
        );
      });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    const triggerWebhookUnobserved = (request: WebhookTriggerRequest) =>
      Effect.gen(function* () {
        const taskId = decodeTaskId(request.hookId);
        const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
          Effect.as({ _tag: "not_found" as const }),
        );
        if (Option.isNone(taskId)) return yield* notFound;
        const rows = yield* getRows(taskId.value).pipe(
          Effect.mapError((cause) =>
            taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
          ),
        );
        const row = rows[0];
        // A wrong token is indistinguishable from an unknown hook, so the URL
        // does not reveal which hooks exist.
        if (
          row === undefined ||
          row.webhook_token === null ||
          !constantTimeEquals(request.token, row.webhook_token)
        ) {
          return yield* notFound;
        }
        const task = yield* decodeRow(row);
        yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
        const schedule = task.schedule;
        if (schedule.type !== "webhook") return yield* notFound;

        const now = yield* localNow;
        const nowMs = DateTime.toEpochMillis(now);
        const directTimestamp =
          request.relayDeliveryId === undefined && request.receivedAt === undefined
            ? parseDirectWebhookTimestamp(request.headers)
            : undefined;
        // Anyone can reach the tunnel directly and set the relay's header, so
        // a receive time is never later than now: a future one would pin the
        // delivery in the log and slip past the task's max age.
        const receivedAt =
          request.receivedAt !== undefined
            ? DateTime.min(
                Option.getOrElse(DateTime.make(request.receivedAt), () => now),
                now,
              )
            : directTimestamp !== undefined
              ? DateTime.min(directTimestamp, now)
              : now;
        const observe = (outcome: WebhookDeliveryOutcome) =>
          observeDelivery(request, outcome, receivedAt, now);
        const deliveryId = ScheduledTaskWebhookDeliveryId.make(
          request.relayDeliveryId === undefined
            ? `delivery:${yield* crypto.randomUUIDv4.pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
            : `delivery:relay:${request.relayDeliveryId}`,
        );
        // A held request may already have reached this environment directly
        // before a timeout; it runs once. Claimed in its own table, kept longer
        // than the relay holds a request, because the delivery log is trimmed.
        // A rate-limited delivery stays held on the relay, so it must give up
        // its claim or the next pass would treat it as already delivered.
        const releaseClaim = <A>(result: A) =>
          request.relayDeliveryId === undefined
            ? Effect.succeed(result)
            : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${request.relayDeliveryId}
              `.pipe(Effect.ignore, Effect.as(result));
        // From the claim until the run is forked nothing may interrupt: a
        // request dropped in between (the relay hangs up after its timeout)
        // would leave a claimed delivery that never runs, or a queue slot
        // that is never released. Everything in here is local and quick.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (request.relayDeliveryId !== undefined) {
              const claimed = yield* sql<{ relay_delivery_id: string }>`
                INSERT INTO scheduled_task_webhook_relay_deliveries
                  (relay_delivery_id, task_id, seen_at)
                VALUES (${request.relayDeliveryId}, ${task.id}, ${iso(now)})
                ON CONFLICT (relay_delivery_id) DO NOTHING
                RETURNING relay_delivery_id
              `.pipe(
                Effect.mapError((cause) =>
                  taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
                ),
              );
              if (claimed.length === 0) {
                // A held request this environment already ran: accepted, not run twice.
                yield* observe("duplicate");
                return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
              }
              // Older claims can no longer be replayed by the relay.
              yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
            }
            const log = (
              outcome: ScheduledTaskWebhookDeliveryOutcome,
              details: {
                readonly signatureVerified?: boolean;
                readonly missing?: ReadonlyArray<string>;
                readonly renderedPrompt?: string;
                readonly error?: string;
              } = {},
            ) =>
              recordDelivery({
                id: deliveryId,
                taskId: task.id,
                receivedAt: iso(receivedAt),
                request,
                outcome,
                signatureVerified: details.signatureVerified ?? false,
                missing: details.missing ?? [],
                renderedPrompt: details.renderedPrompt ?? null,
                ...(details.error === undefined ? {} : { error: details.error }),
              });

            // Verify HMAC signatures BEFORE consuming the accepted-delivery rate slot,
            // so forged-signature floods cannot DoS legitimate webhooks.
            const signature = schedule.signature;
            if (signature !== null) {
              const verified =
                row.webhook_secret !== null &&
                verifyWebhookSignature({
                  signature,
                  secret: row.webhook_secret,
                  headers: request.headers,
                  body: request.body,
                });
              if (!verified) {
                if (yield* takeRejectedSigLogSlot(task.id, nowMs)) {
                  yield* log("rejected_signature");
                }
                yield* observe("rejected_signature");
                // Release any relay claim so a bad signature or transient secret mismatch
                // cannot permanently burn the delivery id for 48 hours.
                return yield* releaseClaim({ _tag: "rejected_signature" as const });
              }
            }

            if (!task.enabled) {
              yield* log("disabled");
              yield* observe("disabled");
              // Release any relay claim so a held delivery runs once the hook is re-enabled.
              return yield* releaseClaim({ _tag: "disabled" as const });
            }
            // Only the first rejected request in a window is logged, so a flood
            // cannot write rows or push the real deliveries out of the log.
            const slot = yield* takeRateSlot(task.id, nowMs);
            if (slot !== "allowed") {
              if (slot === "first_rejected") yield* log("rate_limited");
              yield* observe("rate_limited");
              return yield* releaseClaim({
                _tag: "rate_limited" as const,
                outcome: "rate_limited" as const,
              });
            }
            const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
            if (maxAgeMinutes !== null) {
              const ageMs = nowMs - DateTime.toEpochMillis(receivedAt);
              const futureSkewMs =
                directTimestamp !== undefined ? DateTime.toEpochMillis(directTimestamp) - nowMs : 0;
              if (ageMs > maxAgeMinutes * 60_000 || futureSkewMs > maxAgeMinutes * 60_000) {
                yield* log("expired", { signatureVerified: signature !== null });
                yield* observe("expired");
                return { _tag: "expired" as const };
              }
            }

            // Protect direct webhooks against replays using optional idempotency/delivery-id
            // headers, or body+signature hash for verified HMAC-signed requests.
            let directReplayKey: string | undefined;
            if (request.relayDeliveryId === undefined) {
              const headerKey = extractDirectIdempotencyKey(request.headers);
              if (headerKey !== undefined) {
                directReplayKey = `hdr:${headerKey}`;
              } else if (signature !== null) {
                const sigHeader = request.headers[signature.header.toLowerCase()] ?? "";
                const digest = NodeCrypto.createHash("sha256")
                  .update(sigHeader)
                  .update("\u0000")
                  .update(request.body)
                  .digest("hex");
                directReplayKey = `hmac:${digest}`;
              }
              if (directReplayKey !== undefined) {
                const replayTtlMs = Math.min(
                  WEBHOOK_DIRECT_REPLAY_MAX_TTL_MS,
                  Math.max(
                    maxAgeMinutes !== null
                      ? maxAgeMinutes * 60_000
                      : WEBHOOK_DIRECT_REPLAY_DEFAULT_TTL_MS,
                    60_000,
                  ),
                );
                const claimedDirect = yield* claimDirectReplayKey(
                  task.id,
                  directReplayKey,
                  nowMs,
                  replayTtlMs,
                );
                if (!claimedDirect) {
                  yield* observe("duplicate");
                  return {
                    _tag: "accepted" as const,
                    deliveryId,
                    outcome: "duplicate" as const,
                  };
                }
              }
            }
            const releaseAllClaims = <A>(result: A) =>
              (directReplayKey === undefined
                ? Effect.void
                : releaseDirectReplayKey(task.id, directReplayKey)
              ).pipe(Effect.andThen(releaseClaim(result)));

            const rendered = renderWebhookPrompt(task.prompt, request);
            // A provider refuses a turn this long, so it is not started. The
            // delivery is not retryable, so the claim is kept. Providers trim
            // the prompt before checking, so whitespace around it is free.
            if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
              yield* log("dispatch_failed", {
                signatureVerified: signature !== null,
                missing: rendered.missing,
                renderedPrompt: rendered.prompt,
                error: "The filled-in prompt is too long.",
              });
              yield* observe("prompt_too_long");
              return { _tag: "accepted" as const, deliveryId, outcome: "prompt_too_long" as const };
            }
            // Bound the deliveries one task holds, so steady traffic to a stuck
            // task cannot pile up parked fibers. A refused request is not logged,
            // so it cannot push real deliveries out of the log.
            const queueKey = `${task.id}\u0000${task.createdAt}`;
            const queued = yield* Ref.modify(webhookQueued, (counts) => {
              const count = counts.get(queueKey) ?? 0;
              return count >= WEBHOOK_MAX_QUEUED_PER_TASK
                ? ([false, counts] as const)
                : ([true, new Map(counts).set(queueKey, count + 1)] as const);
            });
            if (!queued) {
              // The task is busy with WEBHOOK_MAX_QUEUED_PER_TASK deliveries already.
              yield* observe("queue_full");
              return yield* releaseAllClaims({
                _tag: "rate_limited" as const,
                outcome: "queue_full" as const,
              });
            }
            // Entries leave the map when their count reaches zero, so a deleted
            // task's key does not linger once its last delivery finishes.
            const release = Ref.update(webhookQueued, (counts) => {
              const next = new Map(counts);
              const count = (next.get(queueKey) ?? 1) - 1;
              if (count <= 0) next.delete(queueKey);
              else next.set(queueKey, count);
              return next;
            });
            yield* recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome: "accepted",
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              durablePendingDispatch: {
                taskCreatedAt: task.createdAt,
                renderedPrompt: rendered.prompt,
                enqueuedAt: iso(now),
              },
            }).pipe(Effect.onError(() => release));
            yield* observe("accepted");
            yield* forkWebhookDeliveryRunner({
              taskSnapshot: task,
              deliveryId,
              renderedPrompt: rendered.prompt,
              releaseQueueSlot: release,
            });
            return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
          }),
        );
      });

    // Recover from a crash or hard shutdown mid-run: rows stuck in 'running'
    // would otherwise be skipped by the due-task filter forever. When a
    // `provider-runtime.continue` restart continuation or active non-terminal
    // run exists on the task's thread, reattach the completion tracker instead
    // of falsely marking the task failed. Otherwise advance next_run_at and
    // increment run_count so the interrupted run does not immediately re-fire.
    const recoverInterruptedRuns = Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const activeRunRows = yield* sql<ActiveRunRow>`
                SELECT task_id, thread_id, run_id, started_at
                FROM scheduled_task_active_runs
                WHERE task_id = ${task.id}
                LIMIT 1
              `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ActiveRunRow>));
              const activeRunRow = activeRunRows[0];
              const candidateThreadId = activeRunRow?.thread_id ?? task.threadId ?? null;

              if (candidateThreadId !== null) {
                const threadId = ThreadId.make(candidateThreadId);
                const priorRunId =
                  activeRunRow?.run_id !== undefined && activeRunRow.run_id !== null
                    ? RunId.make(activeRunRow.run_id)
                    : undefined;
                const pendingContinuation = yield* hasPendingRestartContinuationEffect(threadId);
                const activeThreadRunId = pendingContinuation
                  ? undefined
                  : ((yield* findActiveThreadRunId(threadId)) ??
                    (yield* findRestartContinuationRunId(threadId, priorRunId)));
                if (pendingContinuation || activeThreadRunId !== undefined) {
                  const reserved = yield* Ref.modify(activeRuns, (active) => {
                    if (active.has(task.id)) return [false, active] as const;
                    const next = new Set(active);
                    next.add(task.id);
                    return [true, next] as const;
                  });
                  if (reserved) {
                    const startedAtIso = activeRunRow?.started_at ?? task.lastRunAt ?? iso(now);
                    // Acquire the per-task webhook permit BEFORE `recoverInterruptedRuns`
                    // returns so `replayPendingWebhookDispatches` queues behind the
                    // reattached run instead of colliding with `activeRuns.has(task.id)`.
                    const permit = yield* webhookPermit(task.id);
                    const permitAcquired = yield* Deferred.make<void>();
                    const trackerDone = yield* Deferred.make<void>();
                    const releaseTrackerPermit = Deferred.succeed(trackerDone, undefined).pipe(
                      Effect.asVoid,
                    );
                    yield* Effect.forkIn(
                      permit.withPermits(1)(
                        Deferred.succeed(permitAcquired, undefined).pipe(
                          Effect.andThen(Deferred.await(trackerDone)),
                        ),
                      ),
                      serviceScope,
                    );
                    yield* Deferred.await(permitAcquired);
                    yield* startRunCompletionTracker({
                      taskSnapshot: task,
                      startedAtIso,
                      fireKey: `${task.id}:recovered:${startedAtIso}`,
                      threadId,
                      runId: activeThreadRunId ?? priorRunId,
                      awaitRestartContinuationEffect: pendingContinuation,
                      onCleanup: releaseTrackerPermit,
                    }).pipe(
                      Effect.onExit((exit) =>
                        Exit.isFailure(exit) ? releaseTrackerPermit : Effect.void,
                      ),
                    );
                    yield* Effect.logInfo(
                      "Reattached scheduled task completion tracker across server restart",
                      {
                        taskId: task.id,
                        threadId,
                        pendingContinuation,
                        activeThreadRunId: activeThreadRunId ?? null,
                      },
                    );
                    return;
                  }
                }
              }

              const next = yield* computeNextRunAt(task, now);
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    next_run_at = ${next},
                    updated_at = ${iso(now)},
                    run_count = run_count + 1
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              yield* clearActiveRun(task.id);
              return;
            }
            // The schedule cannot be decoded, so the next occurrence cannot
            // be computed — still release the row so it is not stuck in
            // 'running' (the lenient poller skips it, so it cannot re-fire).
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + 1
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Replay any accepted (`202`) webhook deliveries that were durably persisted
    // before a crash or server restart before they finished dispatching.
    const replayPendingWebhookDispatches = Effect.gen(function* () {
      const pendingRows = yield* sql<PendingWebhookDispatchRow>`
        SELECT delivery_id, task_id, task_created_at, rendered_prompt, enqueued_at
        FROM scheduled_task_webhook_pending_dispatches
        WHERE status = 'pending'
        ORDER BY rowid ASC
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<PendingWebhookDispatchRow>));
      for (const pending of pendingRows) {
        if ((yield* Ref.get(activeWebhookDeliveryIds)).has(pending.delivery_id)) {
          continue;
        }
        const decodedId = decodeTaskId(pending.task_id);
        if (Option.isNone(decodedId)) {
          yield* deletePendingWebhookDispatch(pending.delivery_id);
          continue;
        }
        const taskId = decodedId.value;
        const queueKey = `${taskId}\u0000${pending.task_created_at}`;
        yield* Ref.update(webhookQueued, (counts) => {
          const next = new Map(counts);
          next.set(queueKey, (next.get(queueKey) ?? 0) + 1);
          return next;
        });
        const release = Ref.update(webhookQueued, (counts) => {
          const next = new Map(counts);
          const count = (next.get(queueKey) ?? 1) - 1;
          if (count <= 0) next.delete(queueKey);
          else next.set(queueKey, count);
          return next;
        });
        yield* forkWebhookDeliveryRunner({
          taskSnapshot: { id: taskId, createdAt: pending.task_created_at },
          deliveryId: pending.delivery_id,
          renderedPrompt: pending.rendered_prompt,
          releaseQueueSlot: release,
        });
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not replay pending webhook dispatches", { cause }),
      ),
    );

    if (activation !== undefined) {
      // Production boot: wait until ServerActivation opens (after
      // ProviderRuntimeRecoveryService.recover has enqueued any restart
      // continuations) before recovering interrupted runs and replaying webhooks.
      yield* forkParked(
        recoverInterruptedRuns.pipe(
          Effect.andThen(replayPendingWebhookDispatches),
          Effect.ensuring(Deferred.succeed(startupRecoveryDone, undefined).pipe(Effect.asVoid)),
        ),
      );
    } else {
      // Lightweight test/standalone boot without ServerActivation: recover
      // interrupted runs and queue pending webhook replays synchronously before
      // accepting new triggerWebhook calls, preventing duplicate replay races.
      yield* recoverInterruptedRuns;
      yield* replayPendingWebhookDispatches;
      yield* Deferred.succeed(startupRecoveryDone, undefined);
    }

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    return ScheduledTaskService.of({
      list,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
