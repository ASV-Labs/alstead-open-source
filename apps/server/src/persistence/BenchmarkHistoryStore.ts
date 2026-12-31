import {
  BenchmarkCategory,
  BenchmarkRunState,
  BenchmarkRunStatus,
  IsoDateTime,
  LocalModelBenchmarkEntry,
  NonNegativeInt,
  TaskRoutingLaneModels,
  TrimmedNonEmptyString,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export type BenchmarkHistoryRepositoryError = PersistenceSqlError | PersistenceDecodeError;

const CategoriesJson = Schema.fromJsonString(Schema.Array(BenchmarkCategory));
const EntriesJson = Schema.fromJsonString(Schema.Array(LocalModelBenchmarkEntry));
const LaneModelsJson = Schema.fromJsonString(TaskRoutingLaneModels);

const encodeCategories = Schema.encodeUnknownSync(CategoriesJson);
const decodeCategories = Schema.decodeUnknownSync(CategoriesJson);
const encodeEntries = Schema.encodeUnknownSync(EntriesJson);
const decodeEntries = Schema.decodeUnknownSync(EntriesJson);
const encodeLaneModels = Schema.encodeUnknownSync(LaneModelsJson);
const decodeLaneModels = Schema.decodeUnknownSync(LaneModelsJson);
const decodeRunState = Schema.decodeUnknownSync(BenchmarkRunState);

const RawBenchmarkRunRow = Schema.Struct({
  run_id: TrimmedNonEmptyString,
  computer_id: TrimmedNonEmptyString,
  computer_label: TrimmedNonEmptyString,
  status: BenchmarkRunStatus,
  categories_json: Schema.String,
  total_models: NonNegativeInt,
  completed_models: NonNegativeInt,
  entries_json: Schema.String,
  recommended_lane_models_json: Schema.String,
  started_at: IsoDateTime,
  updated_at: IsoDateTime,
  completed_at: Schema.NullOr(IsoDateTime),
});

type RawBenchmarkRunRow = typeof RawBenchmarkRunRow.Type;

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): BenchmarkHistoryRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : new PersistenceSqlError({ operation: sqlOperation, cause });
}

function hydrateRow(row: RawBenchmarkRunRow): BenchmarkRunState {
  return decodeRunState({
    runId: row.run_id,
    computerId: row.computer_id,
    computerLabel: row.computer_label,
    status: row.status,
    categories: decodeCategories(row.categories_json),
    totalModels: row.total_models,
    completedModels: row.completed_models,
    entries: decodeEntries(row.entries_json),
    recommendedLaneModels: decodeLaneModels(row.recommended_lane_models_json),
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

export class BenchmarkHistoryStore extends Context.Service<
  BenchmarkHistoryStore,
  {
    readonly saveRun: (
      run: BenchmarkRunState,
    ) => Effect.Effect<void, BenchmarkHistoryRepositoryError>;
    readonly getRun: (
      runId: string,
    ) => Effect.Effect<BenchmarkRunState | null, BenchmarkHistoryRepositoryError>;
    readonly listByComputer: (options?: {
      readonly computerId?: string;
      readonly limit?: number;
    }) => Effect.Effect<ReadonlyArray<BenchmarkRunState>, BenchmarkHistoryRepositoryError>;
  }
>()("@alstead/server/persistence/BenchmarkHistoryStore") {}

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const saveRun = (run: BenchmarkRunState): Effect.Effect<void, BenchmarkHistoryRepositoryError> =>
    Effect.gen(function* () {
      const categoriesJson = encodeCategories(run.categories);
      const entriesJson = encodeEntries(run.entries);
      const laneModelsJson = encodeLaneModels(run.recommendedLaneModels);
      yield* sql`
        INSERT INTO local_model_benchmark_runs (
          run_id,
          computer_id,
          computer_label,
          status,
          categories_json,
          total_models,
          completed_models,
          entries_json,
          recommended_lane_models_json,
          started_at,
          updated_at,
          completed_at
        )
        VALUES (
          ${run.runId},
          ${run.computerId},
          ${run.computerLabel},
          ${run.status},
          ${categoriesJson},
          ${run.totalModels},
          ${run.completedModels},
          ${entriesJson},
          ${laneModelsJson},
          ${run.startedAt},
          ${run.updatedAt},
          ${run.completedAt}
        )
        ON CONFLICT (run_id) DO UPDATE SET
          computer_id = excluded.computer_id,
          computer_label = excluded.computer_label,
          status = excluded.status,
          categories_json = excluded.categories_json,
          total_models = excluded.total_models,
          completed_models = excluded.completed_models,
          entries_json = excluded.entries_json,
          recommended_lane_models_json = excluded.recommended_lane_models_json,
          started_at = excluded.started_at,
          updated_at = excluded.updated_at,
          completed_at = excluded.completed_at
      `;
    }).pipe(Effect.mapError(toSqlOrDecodeError("saveBenchmarkRun", "BenchmarkRunState")));

  const getRun = (
    runId: string,
  ): Effect.Effect<BenchmarkRunState | null, BenchmarkHistoryRepositoryError> =>
    sql<RawBenchmarkRunRow>`
      SELECT
        run_id,
        computer_id,
        computer_label,
        status,
        categories_json,
        total_models,
        completed_models,
        entries_json,
        recommended_lane_models_json,
        started_at,
        updated_at,
        completed_at
      FROM local_model_benchmark_runs
      WHERE run_id = ${runId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => {
        const first = rows[0];
        if (!first) return null;
        return hydrateRow(Schema.decodeSync(RawBenchmarkRunRow)(first));
      }),
      Effect.mapError(toSqlOrDecodeError("getBenchmarkRun", "BenchmarkRunState")),
    );

  const listByComputer = (options?: {
    readonly computerId?: string;
    readonly limit?: number;
  }): Effect.Effect<ReadonlyArray<BenchmarkRunState>, BenchmarkHistoryRepositoryError> => {
    const limit = Math.max(
      1,
      Math.min(MAX_LIST_LIMIT, Math.floor(options?.limit ?? DEFAULT_LIST_LIMIT)),
    );
    const computerId = options?.computerId;
    const query =
      computerId !== undefined
        ? sql<RawBenchmarkRunRow>`
            SELECT
              run_id,
              computer_id,
              computer_label,
              status,
              categories_json,
              total_models,
              completed_models,
              entries_json,
              recommended_lane_models_json,
              started_at,
              updated_at,
              completed_at
            FROM local_model_benchmark_runs
            WHERE computer_id = ${computerId}
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ${limit}
          `
        : sql<RawBenchmarkRunRow>`
            SELECT
              run_id,
              computer_id,
              computer_label,
              status,
              categories_json,
              total_models,
              completed_models,
              entries_json,
              recommended_lane_models_json,
              started_at,
              updated_at,
              completed_at
            FROM local_model_benchmark_runs
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ${limit}
          `;
    return query.pipe(
      Effect.map((rows) =>
        rows.map((row) => hydrateRow(Schema.decodeSync(RawBenchmarkRunRow)(row))),
      ),
      Effect.mapError(toSqlOrDecodeError("listBenchmarkHistory", "BenchmarkRunState")),
    );
  };

  return BenchmarkHistoryStore.of({ saveRun, getRun, listByComputer });
});

export const layer = Layer.effect(BenchmarkHistoryStore, make);
