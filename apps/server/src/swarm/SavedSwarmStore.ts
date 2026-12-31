import {
  EnvironmentId,
  IsoDateTime,
  ProviderInstanceId,
  SavedSwarmPreset,
  SwarmAgentOutput,
  SwarmAgentSlot,
  SwarmContextPolicy,
  SwarmError,
  SwarmPattern,
  SwarmRunRecord,
  SwarmRunStatus,
  type SwarmDeletePresetInput,
  type SwarmDeletePresetResult,
  type SwarmSavePresetInput,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

const AgentsJson = Schema.fromJsonString(Schema.Array(SwarmAgentSlot));
const decodeAgentsJson = Schema.decodeUnknownEffect(AgentsJson);
const encodeAgentsJson = Schema.encodeEffect(AgentsJson);

const AgentOutputsJson = Schema.fromJsonString(Schema.Array(SwarmAgentOutput));
const decodeAgentOutputsJson = Schema.decodeUnknownEffect(AgentOutputsJson);
const encodeAgentOutputsJson = Schema.encodeEffect(AgentOutputsJson);

const DisagreementsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeDisagreementsJson = Schema.decodeUnknownEffect(DisagreementsJson);
const encodeDisagreementsJson = Schema.encodeEffect(DisagreementsJson);

const SavedSwarmRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  pattern: SwarmPattern,
  context_policy: SwarmContextPolicy,
  builtin: Schema.Number,
  agents_json: Schema.String,
  created_at: IsoDateTime,
  updated_at: IsoDateTime,
});
const decodeSavedSwarmRows = Schema.decodeUnknownEffect(Schema.Array(SavedSwarmRow));

const SwarmRunRow = Schema.Struct({
  run_id: Schema.String,
  prompt: Schema.String,
  pattern: SwarmPattern,
  context_policy: SwarmContextPolicy,
  status: SwarmRunStatus,
  agents_json: Schema.String,
  agent_outputs_json: Schema.String,
  synthesized_answer: Schema.NullOr(Schema.String),
  unresolved_disagreements_json: Schema.String,
  started_at: IsoDateTime,
  completed_at: Schema.NullOr(IsoDateTime),
});
const decodeSwarmRunRows = Schema.decodeUnknownEffect(Schema.Array(SwarmRunRow));

const BUILTIN_TIMESTAMP: IsoDateTime = "2026-12-30T00:00:00.000Z";
const DEFAULT_ENV_ID = EnvironmentId.make("local");

export const BUILTIN_SWARM_PRESETS: ReadonlyArray<SavedSwarmPreset> = [
  {
    id: "builtin-review-my-code",
    name: "Review my code",
    description:
      "Multi-perspective code review inspecting correctness, security boundaries, and maintainability before synthesizing findings.",
    pattern: "review",
    contextPolicy: "tools_research",
    builtin: true,
    updatedAt: BUILTIN_TIMESTAMP,
    agents: [
      {
        slotId: "correctness-reviewer",
        roleName: "Correctness Reviewer",
        instructions:
          "Inspect control flow, edge cases, concurrency invariants, and error propagation. Cite exact file paths and symbols.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      {
        slotId: "security-auditor",
        roleName: "Security & Boundary Auditor",
        instructions:
          "Audit trust boundaries, input validation, path confinement, auth checks, and potential data leaks.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      {
        slotId: "maintainability-reviewer",
        roleName: "Maintainability Reviewer",
        instructions:
          "Check API clarity, test coverage, type safety, and unintended regressions or dead code.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("gemini"),
        model: "gemini-2.5-pro",
      },
    ],
  },
  {
    id: "builtin-weigh-stack-idea",
    name: "Weigh a stack idea",
    description:
      "Stress-test an architecture or technology choice across systems design, pragmatic delivery, and failure-mode skepticism.",
    pattern: "review",
    contextPolicy: "isolated",
    builtin: true,
    updatedAt: BUILTIN_TIMESTAMP,
    agents: [
      {
        slotId: "systems-architect",
        roleName: "Systems Architect",
        instructions:
          "Evaluate scalability, operational complexity, data consistency, and long-term coupling.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      {
        slotId: "pragmatic-builder",
        roleName: "Pragmatic Builder",
        instructions:
          "Assess developer ergonomics, iteration speed, ecosystem maturity, and maintenance cost.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      {
        slotId: "risk-skeptic",
        roleName: "Skeptic & Risk Analyst",
        instructions:
          "Challenge hidden assumptions, lock-in risks, migration cliffs, and simpler alternatives.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("gemini"),
        model: "gemini-2.5-pro",
      },
    ],
  },
  {
    id: "builtin-help-me-decide",
    name: "Help me decide",
    description:
      "Compare independent decision lenses side-by-side without cross-contamination so you can weigh clear trade-offs.",
    pattern: "compare",
    contextPolicy: "isolated",
    builtin: true,
    updatedAt: BUILTIN_TIMESTAMP,
    agents: [
      {
        slotId: "first-principles",
        roleName: "First-Principles Analyst",
        instructions:
          "Break down the decision from core goals, constraints, and measurable criteria.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      {
        slotId: "devils-advocate",
        roleName: "Devil's Advocate",
        instructions:
          "Argue the strongest case against the obvious option and surface blind spots or opportunity costs.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      {
        slotId: "execution-realist",
        roleName: "Execution Realist",
        instructions: "Focus on near-term execution risk, reversibility, and concrete next steps.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("gemini"),
        model: "gemini-2.5-pro",
      },
    ],
  },
  {
    id: "builtin-research-brief",
    name: "Research brief",
    description:
      "Investigate a question with read-only repo/research tools, cross-check counter-evidence, and produce an executive brief.",
    pattern: "review",
    contextPolicy: "tools_research",
    builtin: true,
    updatedAt: BUILTIN_TIMESTAMP,
    agents: [
      {
        slotId: "primary-investigator",
        roleName: "Primary Investigator",
        instructions:
          "Gather primary evidence from the workspace and available read-only sources, citing every claim.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      {
        slotId: "counter-evidence-checker",
        roleName: "Counter-Evidence Checker",
        instructions:
          "Verify factual claims, search for edge cases or contradicting evidence, and flag gaps.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      {
        slotId: "executive-synthesizer",
        roleName: "Executive Synthesizer",
        instructions:
          "Organize verified findings, key uncertainties, and actionable recommendations concisely.",
        environmentId: DEFAULT_ENV_ID,
        instanceId: ProviderInstanceId.make("gemini"),
        model: "gemini-2.5-pro",
      },
    ],
  },
];

const BUILTIN_PRESET_IDS: ReadonlySet<string> = new Set(
  BUILTIN_SWARM_PRESETS.map((preset) => preset.id),
);
const BUILTIN_PRESET_ORDER: ReadonlyMap<string, number> = new Map(
  BUILTIN_SWARM_PRESETS.map((preset, index) => [preset.id, index]),
);

export function validateSwarmAgentCount(
  pattern: SwarmPattern,
  count: number,
): Effect.Effect<void, SwarmError> {
  if (pattern === "review") {
    if (count < 2 || count > 5) {
      return Effect.fail(
        new SwarmError({
          code: "invalid_agent_count",
          message: `Review swarms require between 2 and 5 agents (received ${count}).`,
        }),
      );
    }
    return Effect.void;
  }
  if (count < 2 || count > 10) {
    return Effect.fail(
      new SwarmError({
        code: "invalid_agent_count",
        message: `Compare swarms require between 2 and 10 agents (received ${count}).`,
      }),
    );
  }
  return Effect.void;
}

const isSwarmError = Schema.is(SwarmError);

const toSwarmError =
  (code: string, message: string) =>
  (cause: unknown): SwarmError =>
    isSwarmError(cause)
      ? cause
      : new SwarmError({
          code,
          message: cause instanceof Error ? `${message}: ${cause.message}` : message,
        });

export class SavedSwarmStore extends Context.Service<
  SavedSwarmStore,
  {
    readonly listSaved: () => Effect.Effect<ReadonlyArray<SavedSwarmPreset>, SwarmError>;
    readonly getPreset: (id: string) => Effect.Effect<SavedSwarmPreset | null, SwarmError>;
    readonly savePreset: (
      input: SwarmSavePresetInput,
    ) => Effect.Effect<SavedSwarmPreset, SwarmError>;
    readonly deletePreset: (
      input: SwarmDeletePresetInput,
    ) => Effect.Effect<SwarmDeletePresetResult, SwarmError>;
    readonly saveRun: (input: {
      readonly run: SwarmRunRecord;
      readonly agents: ReadonlyArray<SwarmAgentSlot>;
    }) => Effect.Effect<void, SwarmError>;
    readonly updateRun: (run: SwarmRunRecord) => Effect.Effect<void, SwarmError>;
    readonly getRun: (runId: string) => Effect.Effect<SwarmRunRecord | null, SwarmError>;
    readonly listRuns: (limit?: number) => Effect.Effect<ReadonlyArray<SwarmRunRecord>, SwarmError>;
  }
>()("@alstead/server/swarm/SavedSwarmStore") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const lock = yield* Semaphore.make(1);

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const ensureBuiltins = lock.withPermits(1)(
    Effect.gen(function* () {
      for (const preset of BUILTIN_SWARM_PRESETS) {
        const agentsJson = yield* encodeAgentsJson(preset.agents);
        yield* sql`
          INSERT OR IGNORE INTO saved_swarms (
            id, name, description, pattern, context_policy, builtin, agents_json, created_at, updated_at
          )
          VALUES (
            ${preset.id},
            ${preset.name},
            ${preset.description},
            ${preset.pattern},
            ${preset.contextPolicy},
            1,
            ${agentsJson},
            ${preset.updatedAt},
            ${preset.updatedAt}
          )
        `;
      }
    }).pipe(Effect.mapError(toSwarmError("persistence_error", "Failed to seed built-in swarms"))),
  );

  const decodePresetRow = (
    row: typeof SavedSwarmRow.Type,
  ): Effect.Effect<SavedSwarmPreset, SwarmError> =>
    decodeAgentsJson(row.agents_json).pipe(
      Effect.map((agents): SavedSwarmPreset => ({
        id: row.id,
        name: row.name,
        description: row.description,
        pattern: row.pattern,
        contextPolicy: row.context_policy,
        builtin: row.builtin !== 0,
        agents,
        updatedAt: row.updated_at,
      })),
      Effect.mapError(toSwarmError("decode_error", "Failed to decode saved swarm preset")),
    );

  const decodeRunRow = (row: typeof SwarmRunRow.Type): Effect.Effect<SwarmRunRecord, SwarmError> =>
    Effect.all([
      decodeAgentOutputsJson(row.agent_outputs_json),
      decodeDisagreementsJson(row.unresolved_disagreements_json),
    ]).pipe(
      Effect.map(([agentOutputs, unresolvedDisagreements]): SwarmRunRecord => ({
        runId: row.run_id,
        prompt: row.prompt,
        pattern: row.pattern,
        contextPolicy: row.context_policy,
        status: row.status,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        agentOutputs,
        synthesizedAnswer: row.synthesized_answer,
        unresolvedDisagreements,
      })),
      Effect.mapError(toSwarmError("decode_error", "Failed to decode swarm run record")),
    );

  const listSaved: SavedSwarmStore["Service"]["listSaved"] = Effect.fn("SavedSwarmStore.listSaved")(
    function* () {
      yield* ensureBuiltins;
      const rows = yield* sql`
        SELECT id, name, description, pattern, context_policy, builtin, agents_json, created_at, updated_at
        FROM saved_swarms
        ORDER BY builtin DESC, updated_at DESC, name ASC
      `.pipe(
        Effect.flatMap(decodeSavedSwarmRows),
        Effect.mapError(toSwarmError("persistence_error", "Failed to list saved swarms")),
      );
      const decoded = yield* Effect.forEach(rows, decodePresetRow);
      return decoded.toSorted((a, b) => {
        if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
        if (a.builtin && b.builtin) {
          return (BUILTIN_PRESET_ORDER.get(a.id) ?? 99) - (BUILTIN_PRESET_ORDER.get(b.id) ?? 99);
        }
        return b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name);
      });
    },
  );

  const getPreset: SavedSwarmStore["Service"]["getPreset"] = Effect.fn("SavedSwarmStore.getPreset")(
    function* (id) {
      yield* ensureBuiltins;
      const rows = yield* sql`
        SELECT id, name, description, pattern, context_policy, builtin, agents_json, created_at, updated_at
        FROM saved_swarms
        WHERE id = ${id}
        LIMIT 1
      `.pipe(
        Effect.flatMap(decodeSavedSwarmRows),
        Effect.mapError(toSwarmError("persistence_error", "Failed to load saved swarm")),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return yield* decodePresetRow(row);
    },
  );

  const savePreset: SavedSwarmStore["Service"]["savePreset"] = Effect.fn(
    "SavedSwarmStore.savePreset",
  )(function* (input) {
    yield* ensureBuiltins;
    yield* validateSwarmAgentCount(input.pattern, input.agents.length);
    const id = input.id ?? `swarm-${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`;
    if (BUILTIN_PRESET_IDS.has(id)) {
      return yield* new SwarmError({
        code: "builtin_immutable",
        message: "Built-in swarm presets cannot be overwritten.",
      });
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existingRows = yield* sql`
          SELECT id, name, description, pattern, context_policy, builtin, agents_json, created_at, updated_at
          FROM saved_swarms
          WHERE id = ${id}
          LIMIT 1
        `.pipe(
          Effect.flatMap(decodeSavedSwarmRows),
          Effect.mapError(
            toSwarmError("persistence_error", "Failed to read existing swarm preset"),
          ),
        );
        const existing = existingRows[0];
        if (existing !== undefined && existing.builtin !== 0) {
          return yield* new SwarmError({
            code: "builtin_immutable",
            message: "Built-in swarm presets cannot be overwritten.",
          });
        }
        const now = yield* nowIso;
        const createdAt = existing?.created_at ?? now;
        const agentsJson = yield* encodeAgentsJson(input.agents).pipe(
          Effect.mapError(toSwarmError("encode_error", "Failed to encode swarm agents")),
        );
        yield* sql`
          INSERT INTO saved_swarms (
            id, name, description, pattern, context_policy, builtin, agents_json, created_at, updated_at
          )
          VALUES (
            ${id},
            ${input.name},
            ${input.description},
            ${input.pattern},
            ${input.contextPolicy},
            0,
            ${agentsJson},
            ${createdAt},
            ${now}
          )
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            pattern = excluded.pattern,
            context_policy = excluded.context_policy,
            agents_json = excluded.agents_json,
            updated_at = excluded.updated_at
        `.pipe(Effect.mapError(toSwarmError("persistence_error", "Failed to save swarm preset")));
        return {
          id,
          name: input.name,
          description: input.description,
          pattern: input.pattern,
          contextPolicy: input.contextPolicy,
          builtin: false,
          agents: input.agents,
          updatedAt: now,
        } satisfies SavedSwarmPreset;
      }),
    );
  });

  const deletePreset: SavedSwarmStore["Service"]["deletePreset"] = Effect.fn(
    "SavedSwarmStore.deletePreset",
  )(function* (input) {
    yield* ensureBuiltins;
    if (BUILTIN_PRESET_IDS.has(input.id)) {
      return yield* new SwarmError({
        code: "builtin_immutable",
        message: "Built-in swarm presets cannot be deleted.",
      });
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existingRows = yield* sql`
          SELECT id, name, description, pattern, context_policy, builtin, agents_json, created_at, updated_at
          FROM saved_swarms
          WHERE id = ${input.id}
          LIMIT 1
        `.pipe(
          Effect.flatMap(decodeSavedSwarmRows),
          Effect.mapError(toSwarmError("persistence_error", "Failed to read swarm preset")),
        );
        const existing = existingRows[0];
        if (existing === undefined) {
          return { id: input.id, deleted: false } satisfies SwarmDeletePresetResult;
        }
        if (existing.builtin !== 0) {
          return yield* new SwarmError({
            code: "builtin_immutable",
            message: "Built-in swarm presets cannot be deleted.",
          });
        }
        yield* sql`DELETE FROM saved_swarms WHERE id = ${input.id}`.pipe(
          Effect.mapError(toSwarmError("persistence_error", "Failed to delete swarm preset")),
        );
        return { id: input.id, deleted: true } satisfies SwarmDeletePresetResult;
      }),
    );
  });

  const saveRun: SavedSwarmStore["Service"]["saveRun"] = Effect.fn("SavedSwarmStore.saveRun")(
    function* (input) {
      const { run, agents } = input;
      const [agentsJson, outputsJson, disagreementsJson] = yield* Effect.all([
        encodeAgentsJson(agents),
        encodeAgentOutputsJson(run.agentOutputs),
        encodeDisagreementsJson(run.unresolvedDisagreements),
      ]).pipe(Effect.mapError(toSwarmError("encode_error", "Failed to encode swarm run")));
      yield* sql`
        INSERT INTO swarm_runs (
          run_id, prompt, pattern, context_policy, status, agents_json, agent_outputs_json,
          synthesized_answer, unresolved_disagreements_json, started_at, completed_at
        )
        VALUES (
          ${run.runId},
          ${run.prompt},
          ${run.pattern},
          ${run.contextPolicy},
          ${run.status},
          ${agentsJson},
          ${outputsJson},
          ${run.synthesizedAnswer},
          ${disagreementsJson},
          ${run.startedAt},
          ${run.completedAt}
        )
      `.pipe(Effect.mapError(toSwarmError("persistence_error", "Failed to persist swarm run")));
    },
  );

  const updateRun: SavedSwarmStore["Service"]["updateRun"] = Effect.fn("SavedSwarmStore.updateRun")(
    function* (run) {
      const [outputsJson, disagreementsJson] = yield* Effect.all([
        encodeAgentOutputsJson(run.agentOutputs),
        encodeDisagreementsJson(run.unresolvedDisagreements),
      ]).pipe(Effect.mapError(toSwarmError("encode_error", "Failed to encode swarm run update")));
      yield* sql`
        UPDATE swarm_runs
        SET status = ${run.status},
            agent_outputs_json = ${outputsJson},
            synthesized_answer = ${run.synthesizedAnswer},
            unresolved_disagreements_json = ${disagreementsJson},
            completed_at = ${run.completedAt}
        WHERE run_id = ${run.runId}
      `.pipe(Effect.mapError(toSwarmError("persistence_error", "Failed to update swarm run")));
    },
  );

  const getRun: SavedSwarmStore["Service"]["getRun"] = Effect.fn("SavedSwarmStore.getRun")(
    function* (runId) {
      const rows = yield* sql`
        SELECT run_id, prompt, pattern, context_policy, status, agents_json, agent_outputs_json,
               synthesized_answer, unresolved_disagreements_json, started_at, completed_at
        FROM swarm_runs
        WHERE run_id = ${runId}
        LIMIT 1
      `.pipe(
        Effect.flatMap(decodeSwarmRunRows),
        Effect.mapError(toSwarmError("persistence_error", "Failed to load swarm run")),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return yield* decodeRunRow(row);
    },
  );

  const listRuns: SavedSwarmStore["Service"]["listRuns"] = Effect.fn("SavedSwarmStore.listRuns")(
    function* (limit = 25) {
      const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      const rows = yield* sql`
        SELECT run_id, prompt, pattern, context_policy, status, agents_json, agent_outputs_json,
               synthesized_answer, unresolved_disagreements_json, started_at, completed_at
        FROM swarm_runs
        ORDER BY started_at DESC
        LIMIT ${boundedLimit}
      `.pipe(
        Effect.flatMap(decodeSwarmRunRows),
        Effect.mapError(toSwarmError("persistence_error", "Failed to list swarm runs")),
      );
      return yield* Effect.forEach(rows, decodeRunRow);
    },
  );

  return SavedSwarmStore.of({
    listSaved,
    getPreset,
    savePreset,
    deletePreset,
    saveRun,
    updateRun,
    getRun,
    listRuns,
  });
});

export const layer = Layer.effect(SavedSwarmStore, make);
