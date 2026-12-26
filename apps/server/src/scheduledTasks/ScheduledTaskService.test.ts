// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Scheduler from "../scheduling/Scheduler.ts";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskError,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";

import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      // Ids that cannot decode as ScheduledTaskId — empty, whitespace-only,
      // and NULL (SQLite's TEXT primary key admits it).
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      // An unparseable next_run_at sorts before every real timestamp, so it
      // passes the due filter and would defect the poll if not skipped.
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    // Corrupt rows sort between the healthy due rows; each is skipped with a
    // warning instead of stopping the poll.
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    // The typed diagnostic carries a taskId only when the stored id itself
    // decodes; the corrupt-id rows are still skipped, not fatal.
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      // An interval that decodes but overflows the representable DateTime
      // range must not defect recovery or the poll.
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        // A due row with an unparseable next_run_at must not defect the poll
        // before the healthy due tasks run.
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      // it.effect freezes the clock; pin it just past the seeded due time so
      // the poll sees the rows as due.
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      // Runs are dispatched serially, so the fourth dispatch can only happen
      // after the first three runs' completions were recorded — a drain
      // receipt for the poll fiber, never a sleep. The fourth launch is held
      // open so its in-flight state is observed deterministically.
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                      Effect.andThen((n) =>
                        n === 4
                          ? Deferred.succeed(lastDispatched, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseLast)),
                            )
                          : Effect.void,
                      ),
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
                Layer.succeed(ScheduledTaskService.ScheduledTaskPollConcurrency, 1),
              ),
            ),
          );
          // The poll loop delays before its first pass, so the frozen test
          // clock must advance once to trigger it.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          // The fourth dispatch implies the first three completions landed;
          // markRunning commits before dispatch, so due-third is 'running'.
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 9);
      // The decodable stuck run is rescheduled for its next occurrence; the
      // undecodable and unrepresentable rows are released without a next run.
      // A NULL id must still match its own row — `= NULL` never does.
      assert.equal(byId.get("stuck-valid")?.last_run_status, "failed");
      assert.isNotNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      const stuckHuge = byId.get("stuck-huge");
      assert.equal(stuckHuge?.last_run_status, "failed");
      assert.isNull(stuckHuge?.next_run_at);
      for (const id of ["stuck-valid", "stuck-corrupt", "stuck-huge", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      // The healthy due tasks were dispatched and recorded failed runs; the
      // corrupt due row was skipped without running.
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.isTrue(row?.last_run_error?.includes("test launch failure") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "treats a next_run_at corrupted before the dispatch re-read as not due instead of defecting the poll",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      // Equal next_run_at means dispatch order follows task_id order.
      for (const row of [
        { id: "run-a", next: now, status: "never" },
        { id: "run-b-victim", next: now, status: "never" },
        { id: "run-c", next: now, status: "never" },
        { id: "run-d", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                      // A concurrent writer (the CLI shares the SQLite file)
                      // corrupts the next row between the poll read and its
                      // dispatch re-read. Serial dispatch makes the
                      // interleaving deterministic.
                      Effect.andThen((n) =>
                        n === 1
                          ? sql`UPDATE scheduled_tasks
                                SET next_run_at = ''
                                WHERE task_id = 'run-b-victim'`.pipe(Effect.asVoid, Effect.orDie)
                          : n === 3
                            ? Deferred.succeed(lastDispatched, undefined).pipe(
                                Effect.andThen(Deferred.await(releaseLast)),
                              )
                            : Effect.void,
                      ),
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
                Layer.succeed(ScheduledTaskService.ScheduledTaskPollConcurrency, 1),
              ),
            ),
          );
          yield* TestClock.adjust("6 seconds");
          // The third dispatch (run-d) can only happen after the victim's
          // re-read was handled — a receipt that the poll fiber survived.
          yield* Deferred.await(lastDispatched);
          assert.equal(yield* Ref.get(dispatched), 3);
          const rows = yield* sql<{
            task_id: string;
            last_run_status: string;
            next_run_at: string | null;
            run_count: number;
          }>`SELECT task_id, last_run_status, next_run_at, run_count
             FROM scheduled_tasks ORDER BY task_id`;
          const byId = new Map(rows.map((row) => [row.task_id, row]));
          const victim = byId.get("run-b-victim");
          assert.equal(victim?.last_run_status, "never");
          assert.equal(victim?.run_count, 0);
          assert.equal(victim?.next_run_at, "");
          for (const id of ["run-a", "run-c"]) {
            const row = byId.get(id);
            assert.equal(row?.last_run_status, "failed");
            assert.equal(row?.run_count, 1);
          }
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.live("runs real shell gate scripts with exit 0, non-zero skip, cwd, and timeout", () =>
  Effect.gen(function* () {
    const tmpDir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gate-script-")),
    );
    try {
      const platform = yield* HostProcess.Platform;
      const isWindows = platform === "win32";
      const existsScript = isWindows
        ? "if exist trigger.flag (exit 0) else (exit 1)"
        : "test -f trigger.flag";
      const sleepScript = isWindows
        ? `"${process.execPath}" -e "setTimeout(()=>{}, 5000)"`
        : "sleep 5";
      const markerPath = NodePath.join(tmpDir, "trigger.flag");
      const missingOutcome = yield* ScheduledTaskService.runGateScriptShell({
        script: existsScript,
        cwd: tmpDir,
        timeoutMs: 5_000,
      });
      assert.equal(missingOutcome._tag, "skipped");

      yield* Effect.promise(() => NodeFSP.writeFile(markerPath, "ok"));
      const presentOutcome = yield* ScheduledTaskService.runGateScriptShell({
        script: existsScript,
        cwd: tmpDir,
        timeoutMs: 5_000,
      });
      assert.deepEqual(presentOutcome, { _tag: "passed" });

      const timedOutOutcome = yield* ScheduledTaskService.runGateScriptShell({
        script: sleepScript,
        cwd: tmpDir,
        timeoutMs: 100,
      });
      assert.deepEqual(timedOutOutcome, { _tag: "timed_out" });
    } finally {
      yield* Effect.promise(() =>
        NodeFSP.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      );
    }
  }),
);

it.effect(
  "gates scheduled runs on gateScript exit code and timeout while bypassing gateScript on runNow",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      const projectCwd = "/tmp/gate-project-root";
      yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES ('project:gate', 'Gate Project', ${projectCwd}, '[]', ${now}, ${now})
      `;

      const gateCalls = yield* Ref.make<
        ReadonlyArray<{
          readonly script: string;
          readonly cwd: string | undefined;
          readonly timeoutMs: number;
        }>
      >([]);
      const launchedTasks = yield* Ref.make<ReadonlyArray<string>>([]);
      const allHandled = yield* Deferred.make<void>();
      const gateCount = yield* Ref.make(0);

      const gateRunnerLayer = Layer.succeed(ScheduledTaskService.ScheduledTaskGateRunner, (input) =>
        Effect.gen(function* () {
          yield* Ref.update(gateCalls, (calls) => [...calls, input]);
          const count = yield* Ref.updateAndGet(gateCount, (n) => n + 1);
          if (count === 3) {
            yield* Deferred.succeed(allHandled, undefined);
          }
          if (input.script === "check-pass") return { _tag: "passed" as const };
          if (input.script === "check-timeout") return { _tag: "timed_out" as const };
          return { _tag: "skipped" as const, exitCode: 1, signal: null };
        }),
      );

      yield* TestClock.setTime(Date.parse(now) + 1_000);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                gateRunnerLayer,
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (launchInput) =>
                    Ref.update(launchedTasks, (items) => [
                      ...items,
                      launchInput.initialMessage?.scheduledTaskId ?? launchInput.title,
                    ]).pipe(Effect.as({} as never)),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
                Layer.succeed(ScheduledTaskService.ScheduledTaskPollConcurrency, 1),
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );

          for (const spec of [
            { id: "gate-a-skip", gateScript: "check-skip" },
            { id: "gate-b-timeout", gateScript: "check-timeout" },
            { id: "gate-c-pass", gateScript: "check-pass" },
          ]) {
            const input = yield* decodeUpsertInput({
              id: spec.id,
              title: spec.id,
              prompt: "Do work",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              projectId: "project:gate",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              creationSource: "web",
              gateScript: spec.gateScript,
            });
            yield* service.upsert(input);
            yield* sql`UPDATE scheduled_tasks SET next_run_at = ${now} WHERE task_id = ${spec.id}`;
          }

          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(allHandled);

          // Wait briefly via a second clock tick for gate-c-pass completion to flush,
          // then inspect persisted rows via service.list().
          yield* TestClock.adjust("1 second");
          const listed = yield* service.list();
          const byId = new Map(listed.tasks.map((task) => [task.id, task]));

          const calls = yield* Ref.get(gateCalls);
          assert.equal(calls.length, 3);
          for (const call of calls) {
            assert.equal(call.cwd, projectCwd);
            assert.equal(call.timeoutMs, ScheduledTaskService.SCHEDULED_TASK_GATE_TIMEOUT_MS);
          }

          // Only gate-c-pass woke the agent during the scheduled poll.
          assert.deepEqual(yield* Ref.get(launchedTasks), ["gate-c-pass"]);

          const skipped = byId.get("gate-a-skip" as never);
          assert.equal(skipped?.lastRunStatus, "skipped");
          assert.isNull(skipped?.lastRunError);
          assert.equal(skipped?.runCount, 0);
          assert.isNotNull(skipped?.lastRunAt);
          assert.isTrue((skipped?.nextRunAt ?? "") > now);

          const timedOut = byId.get("gate-b-timeout" as never);
          assert.equal(timedOut?.lastRunStatus, "failed");
          assert.equal(timedOut?.lastRunError, "Gate script timed out after 60s.");
          assert.equal(timedOut?.runCount, 0);
          assert.isNotNull(timedOut?.lastRunAt);
          assert.isTrue((timedOut?.nextRunAt ?? "") > now);

          const passed = byId.get("gate-c-pass" as never);
          assert.equal(passed?.lastRunStatus, "succeeded");
          assert.isNull(passed?.lastRunError);
          assert.equal(passed?.runCount, 1);

          // Manual runNow bypasses gateScript completely (even on a skipping gate).
          const manual = yield* service.runNow({ id: "gate-a-skip" as never });
          assert.equal(manual.task.lastRunStatus, "succeeded");
          assert.equal(manual.task.runCount, 1);
          assert.equal((yield* Ref.get(gateCalls)).length, 3);
          assert.deepEqual(yield* Ref.get(launchedTasks), ["gate-c-pass", "gate-a-skip"]);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("enforces user-only gateScript invariant against MCP mutations", () =>
  Effect.gen(function* () {
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const base = {
        id: "scheduled-task:user-gated",
        title: "Nightly check",
        prompt: "Inspect repo",
        enabled: true,
        schedule: { type: "interval" as const, everyMs: 60_000 },
        projectId: "project:test",
        workspaceStrategy: { type: "root" as const },
        modelSelection: { instanceId: "codex", model: "gpt-5" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };

      // User creates a task with a gateScript.
      const created = yield* service.upsert(
        yield* decodeUpsertInput({
          ...base,
          creationSource: "web",
          gateScript: "git status --porcelain | grep -q .",
        }),
      );
      assert.equal(created.task.gateScript, "git status --porcelain | grep -q .");

      // Agent MCP call trying to set or clear gateScript is rejected.
      const mcpSetFailure = yield* service
        .upsert(
          yield* decodeUpsertInput({
            ...base,
            creationSource: "mcp",
            gateScript: "echo pwned",
          }),
        )
        .pipe(Effect.flip);
      assert.include(mcpSetFailure.message, "Agents cannot configure gate scripts");

      const mcpClearFailure = yield* service
        .upsert(
          yield* decodeUpsertInput({
            ...base,
            creationSource: "mcp",
            gateScript: null,
          }),
        )
        .pipe(Effect.flip);
      assert.include(mcpClearFailure.message, "Agents cannot configure gate scripts");

      // Agent MCP update (which omits gateScript, preserving existing creationSource)
      // must keep the user's gateScript untouched.
      const agentUpdated = yield* service.upsert(
        yield* decodeUpsertInput({
          ...base,
          title: "Updated by agent",
          creationSource: created.task.creationSource,
        }),
      );
      assert.equal(agentUpdated.task.title, "Updated by agent");
      assert.equal(agentUpdated.task.gateScript, "git status --porcelain | grep -q .");

      // User can explicitly clear gateScript by passing null.
      const userCleared = yield* service.upsert(
        yield* decodeUpsertInput({
          ...base,
          creationSource: "web",
          gateScript: null,
        }),
      );
      assert.isNull(userCleared.task.gateScript);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("kills entire POSIX process group on gate script timeout so grandchildren never leak", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const tmpDir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gate-pgroup-")),
    );
    const pidFile = NodePath.join(tmpDir, "grandchild.pid");
    try {
      const outcome = yield* ScheduledTaskService.runGateScriptShell({
        script: `sleep 30 & echo $! > "${pidFile}"; wait`,
        cwd: tmpDir,
        timeoutMs: 250,
      });
      assert.deepEqual(outcome, { _tag: "timed_out" });

      const rawPid = yield* Effect.promise(() => NodeFSP.readFile(pidFile, "utf8").catch(() => ""));
      const grandchildPid = Number(rawPid.trim());
      assert.isTrue(Number.isInteger(grandchildPid) && grandchildPid > 0);

      // Give the OS kernel a brief moment to reap SIGKILL, then verify ESRCH.
      let alive = true;
      for (let i = 0; i < 20; i += 1) {
        const stillAlive = yield* Effect.sync(() => {
          try {
            process.kill(grandchildPid, 0);
            return true;
          } catch {
            return false;
          }
        });
        if (!stillAlive) {
          alive = false;
          break;
        }
        yield* Effect.sleep("25 millis");
      }
      assert.isFalse(alive, `Grandchild PID ${grandchildPid} leaked after gate timeout`);
    } finally {
      yield* Effect.promise(() =>
        NodeFSP.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      );
    }
  }),
);

it.effect(
  "tracks scheduled runs to true completion, prevents overlapping launches while running, and records real run outcome",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now) + 1_000);

      const launchCount = yield* Ref.make(0);
      const run1Launched = yield* Deferred.make<void>();
      const finishRun1 = yield* Deferred.make<string>();
      const run2Launched = yield* Deferred.make<void>();
      const finishRun2 = yield* Deferred.make<string>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(launchCount, (n) => n + 1).pipe(
                      Effect.tap((n) =>
                        n === 1
                          ? Deferred.succeed(run1Launched, undefined)
                          : Deferred.succeed(run2Launched, undefined),
                      ),
                      Effect.map(
                        (n) =>
                          ({
                            threadId: ThreadId.make(`thread-sched-${n}`),
                            projection: {
                              runs: [{ id: RunId.make(`run-sched-${n}`), status: "running" }],
                            },
                            resumed: false,
                          }) as never,
                      ),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: (input) =>
                    (input.runId === "run-sched-1"
                      ? Deferred.await(finishRun1)
                      : Deferred.await(finishRun2)
                    ).pipe(
                      Effect.map(
                        (status) =>
                          ({
                            threadId: input.threadId,
                            run: { id: input.runId, status },
                            timedOut: false,
                          }) as never,
                      ),
                    ),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );
          const { task } = yield* service.upsert(
            yield* decodeUpsertInput({
              id: "scheduled-task:overlap-guard",
              title: "Slow agent job",
              prompt: "Do deep work",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              projectId: "project:overlap",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
          );
          yield* sql`UPDATE scheduled_tasks SET next_run_at = ${now} WHERE task_id = ${task.id}`;

          // Trigger first poll -> launches run-sched-1.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(run1Launched);
          yield* Effect.yieldNow;

          // While run-sched-1 is still executing, lastRunStatus MUST remain 'running'!
          const duringRun = (yield* service.list()).tasks[0]!;
          assert.equal(duringRun.lastRunStatus, "running");
          assert.equal(duringRun.runCount, 0);

          // Advance past the 60s interval while run-sched-1 is STILL running:
          // NO overlapping second launch may occur!
          yield* TestClock.adjust("2 minutes");
          assert.equal(yield* Ref.get(launchCount), 1);

          // Even manual runNow is rejected while the scheduled turn is running!
          const overlapErr = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
          assert.include(overlapErr.message, "Could not run schedule task");

          // Run 1 actually FAILS -> task records real 'failed' outcome!
          yield* Deferred.succeed(finishRun1, "failed");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const afterFailure = (yield* service.list()).tasks[0]!;
          assert.equal(afterFailure.lastRunStatus, "failed");
          assert.include(afterFailure.lastRunError ?? "", "failed");
          assert.equal(afterFailure.runCount, 1);

          // Next cycle launches run-sched-2 and completes -> records 'succeeded'!
          yield* TestClock.adjust("70 seconds");
          yield* Deferred.await(run2Launched);
          yield* Deferred.succeed(finishRun2, "completed");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const afterSuccess = (yield* service.list()).tasks[0]!;
          assert.equal(afterSuccess.lastRunStatus, "succeeded");
          assert.isNull(afterSuccess.lastRunError);
          assert.equal(afterSuccess.runCount, 2);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "runs due tasks with bounded parallelism so one slow gate script does not starve others",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now) + 1_000);

      const slowGateStarted = yield* Deferred.make<void>();
      const releaseSlowGate = yield* Deferred.make<void>();
      const fastDispatched = yield* Deferred.make<void>();
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.succeed(ScheduledTaskService.ScheduledTaskGateRunner, (input) =>
                  input.script === "slow-gate"
                    ? Deferred.succeed(slowGateStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseSlowGate)),
                        Effect.as({ _tag: "passed" as const }),
                      )
                    : Effect.succeed({ _tag: "passed" as const }),
                ),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (launchInput) =>
                    Ref.updateAndGet(launched, (all) => [...all, launchInput.title]).pipe(
                      Effect.tap((all) =>
                        all.includes("fast-task-1") && all.includes("fast-task-2")
                          ? Deferred.succeed(fastDispatched, undefined)
                          : Effect.void,
                      ),
                      Effect.as({} as never),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );
          for (const spec of [
            { id: "task-a-slow", title: "slow-task", gateScript: "slow-gate" },
            { id: "task-b-fast", title: "fast-task-1", gateScript: "fast-gate" },
            { id: "task-c-fast", title: "fast-task-2", gateScript: "fast-gate" },
          ]) {
            yield* service.upsert(
              yield* decodeUpsertInput({
                id: spec.id,
                title: spec.title,
                prompt: "Run",
                enabled: true,
                schedule: { type: "interval", everyMs: 60_000 },
                projectId: "project:parallel-gates",
                workspaceStrategy: { type: "root" },
                modelSelection: { instanceId: "codex", model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                creationSource: "web",
                gateScript: spec.gateScript,
              }),
            );
            yield* sql`UPDATE scheduled_tasks SET next_run_at = ${now} WHERE task_id = ${spec.id}`;
          }

          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(slowGateStarted);
          // Both fast tasks dispatch while slow-gate is STILL blocked!
          yield* Deferred.await(fastDispatched);
          const beforeRelease = yield* Ref.get(launched);
          assert.include(beforeRelease, "fast-task-1");
          assert.include(beforeRelease, "fast-task-2");
          assert.notInclude(beforeRelease, "slow-task");

          yield* Deferred.succeed(releaseSlowGate, undefined);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "retries transient dispatch failures with backoff and fails fast on non-retryable errors",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now) + 1_000);

      const transientAttempts = yield* Ref.make<ReadonlyArray<string>>([]);
      const permanentAttempts = yield* Ref.make(0);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.succeed(ScheduledTaskService.ScheduledTaskDispatchRetryPolicy, {
                  maxAttempts: 3,
                  baseDelayMs: 1_000,
                  maxDelayMs: 5_000,
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (input) => {
                    if (input.title === "Transient task") {
                      return Ref.updateAndGet(transientAttempts, (all) => [
                        ...all,
                        input.commandId,
                      ]).pipe(
                        Effect.flatMap((all) =>
                          all.length < 3
                            ? Effect.fail(
                                new ThreadLaunchService.ThreadLaunchError({
                                  operation: "dispatch-message",
                                  commandId: input.commandId,
                                  projectId: input.projectId,
                                  cause: new Error("temporary sqlite busy"),
                                }),
                              )
                            : Effect.succeed({} as never),
                        ),
                      );
                    }
                    return Ref.update(permanentAttempts, (n) => n + 1).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new ThreadManagementService.ThreadManagementProviderInstanceDisabledError(
                            {
                              projectId: ProjectId.make("project:retry"),
                              instanceId: ProviderInstanceId.make("codex"),
                            },
                          ),
                        ),
                      ),
                    );
                  },
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );

          const { task: transientTask } = yield* service.upsert(
            yield* decodeUpsertInput({
              id: "scheduled-task:transient",
              title: "Transient task",
              prompt: "Run",
              enabled: true,
              schedule: { type: "fixed_time", timeOfDay: "09:00" },
              projectId: "project:retry",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
          );
          const { task: permanentTask } = yield* service.upsert(
            yield* decodeUpsertInput({
              id: "scheduled-task:permanent",
              title: "Permanent task",
              prompt: "Run",
              enabled: true,
              schedule: { type: "fixed_time", timeOfDay: "09:00" },
              projectId: "project:retry",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
          );
          yield* sql`UPDATE scheduled_tasks SET next_run_at = ${now} WHERE task_id IN (${transientTask.id}, ${permanentTask.id})`;

          // Tick to start both; permanent fails immediately (1 attempt), transient retries at +1s and +2s!
          yield* TestClock.adjust("6 seconds");
          yield* TestClock.adjust("3 seconds");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const commandIds = yield* Ref.get(transientAttempts);
          assert.equal(commandIds.length, 3);
          // All 3 retry attempts reused the exact same idempotent commandId!
          assert.equal(new Set(commandIds).size, 1);
          assert.equal(yield* Ref.get(permanentAttempts), 1);

          const listed = yield* service.list();
          const byId = new Map(listed.tasks.map((t) => [t.id, t]));
          assert.equal(byId.get(transientTask.id)?.lastRunStatus, "succeeded");
          assert.equal(byId.get(permanentTask.id)?.lastRunStatus, "failed");
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "tracks manual runNow to completion, blocks overlapping scheduled ticks, and interrupts active tracker on deleteTask",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now) + 1_000);

      const launchCount = yield* Ref.make(0);
      const finishManual1 = yield* Deferred.make<string>();
      const tracker2Started = yield* Deferred.make<void>();
      const tracker2Interrupted = yield* Deferred.make<void>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(launchCount, (n) => n + 1).pipe(
                      Effect.map(
                        (n) =>
                          ({
                            threadId: ThreadId.make(`thread-manual-${n}`),
                            projection: {
                              runs: [{ id: RunId.make(`run-manual-${n}`), status: "running" }],
                            },
                            resumed: false,
                          }) as never,
                      ),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: (input) =>
                    input.runId === "run-manual-1"
                      ? Deferred.await(finishManual1).pipe(
                          Effect.map(
                            (status) =>
                              ({
                                threadId: input.threadId,
                                run: { id: input.runId, status },
                                timedOut: false,
                              }) as never,
                          ),
                        )
                      : Deferred.succeed(tracker2Started, undefined).pipe(
                          Effect.andThen(Effect.never),
                          Effect.onInterrupt(() =>
                            Deferred.succeed(tracker2Interrupted, undefined).pipe(Effect.asVoid),
                          ),
                        ),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );
          const { task } = yield* service.upsert(
            yield* decodeUpsertInput({
              id: "scheduled-task:manual-track",
              title: "Manual tracked task",
              prompt: "Run now",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              projectId: "project:manual",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
          );
          // Make the task immediately due for scheduled ticks too.
          yield* sql`UPDATE scheduled_tasks SET next_run_at = ${now} WHERE task_id = ${task.id}`;

          // Manual runNow launches and returns 'running' while tracking to completion.
          const started = yield* service.runNow({ id: task.id });
          assert.equal(started.task.lastRunStatus, "running");
          assert.equal(yield* Ref.get(launchCount), 1);

          // Advance past scheduled poll ticks while manual run is still active: NO overlap!
          yield* TestClock.adjust("2 minutes");
          assert.equal(yield* Ref.get(launchCount), 1);

          // Finish manual run 1 -> task settles as 'succeeded'.
          yield* Deferred.succeed(finishManual1, "completed");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const settled = (yield* service.list()).tasks[0]!;
          assert.equal(settled.lastRunStatus, "succeeded");
          assert.equal(settled.runCount, 1);

          // Start a second manual run and delete the task mid-flight:
          // deleteTask MUST interrupt the active tracker fiber cleanly and delete active run row!
          yield* service.runNow({ id: task.id });
          yield* Deferred.await(tracker2Started);
          yield* service.delete({ id: task.id });
          yield* Deferred.await(tracker2Interrupted);

          const remainingActive = yield* sql<{ readonly task_id: string }>`
            SELECT task_id FROM scheduled_task_active_runs WHERE task_id = ${task.id}
          `;
          assert.equal(remainingActive.length, 0);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "reattaches completion tracker across restart when a provider-runtime.continue effect is pending instead of falsely failing",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now) + 1_000);

      // Seed two tasks stuck in 'running' from before restart.
      yield* insertRow(
        sql,
        { id: "task-continuing", next: now, enabled: 1, status: "running" },
        now,
      );
      yield* insertRow(sql, { id: "task-orphaned", next: now, enabled: 1, status: "running" }, now);
      yield* sql`UPDATE scheduled_tasks SET last_run_at = ${now} WHERE task_id IN ('task-continuing', 'task-orphaned')`;

      // Seed active run record + pending `provider-runtime.continue` effect for task-continuing.
      yield* sql`
        CREATE TABLE IF NOT EXISTS scheduled_task_active_runs (
          task_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          started_at TEXT NOT NULL
        )
      `;
      yield* sql`
        INSERT INTO scheduled_task_active_runs (task_id, thread_id, run_id, started_at)
        VALUES ('task-continuing', 'thread-continuing-1', 'run-old-1', ${now})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json,
          status, attempt_count, available_at, created_at, updated_at
        )
        VALUES (
          'effect:restart-continuation:run-old-1',
          'cmd-recover-1',
          'thread-continuing-1',
          'provider-runtime.continue',
          '{"type":"provider-runtime.continue","sourceRunId":"run-old-1"}',
          'pending',
          0,
          ${now},
          ${now},
          ${now}
        )
      `;

      // Seed the prior cancelled run in `orchestration_v2_projection_runs` so continuation lookup can match it.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
        ) VALUES (
          'run-old-1',
          'thread-continuing-1',
          1,
          'codex',
          'pt-1',
          'cancelled',
          '2026-06-01T09:00:00.000Z',
          '2026-06-01T09:00:30.000Z',
          ${JSON.stringify({ id: "run-old-1", ordinal: 1, status: "cancelled" })}
        )
      `;

      const activationGate = yield* Deferred.make<void>();
      const waitCalled = yield* Deferred.make<RunId | undefined>();
      const finishContinuedRun = yield* Deferred.make<string>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.succeed(ServerActivation, Deferred.await(activationGate)),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: (input) =>
                    Deferred.succeed(waitCalled, input.runId).pipe(
                      Effect.andThen(Deferred.await(finishContinuedRun)),
                      Effect.map(
                        (status) =>
                          ({
                            threadId: input.threadId,
                            run: { id: input.runId ?? RunId.make("run-continued-2"), status },
                            timedOut: false,
                          }) as never,
                      ),
                    ),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );

          // Open ServerActivation (simulating completion of ProviderRuntimeRecoveryService.recover).
          yield* Deferred.succeed(activationGate, undefined);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const duringContinuation = new Map((yield* service.list()).tasks.map((t) => [t.id, t]));
          // Orphaned task (no continuation effect) was failed cleanly.
          assert.equal(duringContinuation.get("task-orphaned" as never)?.lastRunStatus, "failed");
          // Continuing task stayed 'running' and did NOT falsely fail!
          assert.equal(
            duringContinuation.get("task-continuing" as never)?.lastRunStatus,
            "running",
          );

          // Simulate EffectWorker finishing `provider-runtime.continue` with a fast-completing
          // continuation run that ALREADY reached `completed` status before our tracker poll ran!
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
            ) VALUES (
              'run-continued-2',
              'thread-continuing-1',
              2,
              'codex',
              'pt-1',
              'completed',
              '2026-06-01T09:01:00.000Z',
              '2026-06-01T09:01:01.000Z',
              ${JSON.stringify({
                id: "run-continued-2",
                ordinal: 2,
                status: "completed",
                restartContinuationOfRunId: "run-old-1",
              })}
            )
          `;
          yield* sql`
            UPDATE orchestration_v2_effect_outbox
            SET status = 'succeeded'
            WHERE effect_id = 'effect:restart-continuation:run-old-1'
          `;
          yield* TestClock.adjust("300 millis");
          const waitedRunId = yield* Deferred.await(waitCalled);
          // MUST resolve and pass the exact continuation runId even when already terminal (`completed`)!
          assert.equal(waitedRunId, "run-continued-2");

          // Continued run succeeds -> task settles as 'succeeded'!
          yield* Deferred.succeed(finishContinuedRun, "completed");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const afterCompletion = new Map((yield* service.list()).tasks.map((t) => [t.id, t]));
          assert.equal(afterCompletion.get("task-continuing" as never)?.lastRunStatus, "succeeded");
          assert.equal(afterCompletion.get("task-continuing" as never)?.runCount, 1);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "wires timezone-aware DST scheduling and cron metadata overrides end-to-end in ScheduledTaskService",
  () =>
    Effect.gen(function* () {
      // 2026-04-04T15:00:00Z is 2026-04-05 02:00 AEDT (UTC+11) right before Sydney's DST fall-back.
      yield* TestClock.setTime(Date.parse("2026-04-04T15:00:00.000Z"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.succeed(
                  ScheduledTaskService.ScheduledTaskDefaultTimeZone,
                  "Australia/Sydney",
                ),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () => Effect.succeed({} as never),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );

          const { task } = yield* service.upsert(
            yield* decodeUpsertInput({
              id: "scheduled-task:sydney-dst",
              title: "Sydney DST Job",
              prompt: "Run",
              enabled: true,
              schedule: { type: "fixed_time", timeOfDay: "02:30" },
              projectId: "project:tz",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
          );
          // First occurrence of 02:30 on fall-back night = 02:30 AEDT = 2026-04-04T15:30:00.000Z.
          assert.equal(task.nextRunAt, "2026-04-04T15:30:00.000Z");

          // Advance past 15:30Z -> task fires once and reschedules to next day 02:30 AEST (2026-04-05T16:30:00.000Z),
          // NOT the second 02:30 AEST pass at 2026-04-04T16:30:00.000Z!
          yield* TestClock.adjust("31 minutes");
          yield* Effect.yieldNow;
          const afterFire = (yield* service.list()).tasks[0]!;
          assert.equal(afterFire.runCount, 1);
          assert.equal(afterFire.nextRunAt, "2026-04-05T16:30:00.000Z");

          // Override task with a weekend cron schedule in America/New_York (`30 9 * * FRI-SUN`).
          // Current clock is 2026-04-04T15:31Z (Saturday 11:31 EDT) -> next match is Sunday 2026-04-05 09:30 EDT = 13:30Z!
          const updatedMeta = yield* ScheduledTaskService.setTaskScheduleMetadata({
            taskId: task.id,
            timeZone: "America/New_York",
            cronExpression: "30 9 * * FRI-SUN",
          });
          assert.equal(updatedMeta.timeZone, "America/New_York");
          assert.equal(updatedMeta.cronExpression, "30 9 * * FRI-SUN");
          assert.equal(updatedMeta.nextRunAt, "2026-04-05T13:30:00.000Z");

          const listedAfterMeta = (yield* service.list()).tasks[0]!;
          assert.equal(listedAfterMeta.nextRunAt, "2026-04-05T13:30:00.000Z");
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("applies deterministic full-jitter backoff to transient dispatch retries", () =>
  Effect.gen(function* () {
    assert.equal(
      ScheduledTaskService.computeScheduledDispatchRetryDelayMs(1, {
        maxAttempts: 3,
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        jitterRandom: () => 0.5,
      }),
      500,
    );
    assert.equal(
      ScheduledTaskService.computeScheduledDispatchRetryDelayMs(2, {
        maxAttempts: 3,
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        jitterRandom: () => 0.25,
      }),
      500,
    );
    assert.equal(
      ScheduledTaskService.computeScheduledDispatchRetryDelayMs(4, {
        maxAttempts: 5,
        baseDelayMs: 1_000,
        maxDelayMs: 5_000,
        jitterRandom: () => 1,
      }),
      5_000,
    );
  }),
);
