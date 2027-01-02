// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  type EditLearningProposal,
  type EditLearningProposalStatus,
  IsoDateTime,
  type MemoryCategory,
  type MemoryConnectedFolder,
  MemoryConsentPolicy,
  type MemoryConsentSettingsState,
  MemoryHubError,
  type MemoryItem,
  type MemoryOutboundDestination,
  type MemorySourceKind,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const StringArrayFromJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeStringArrayJson = Schema.decodeUnknownSync(StringArrayFromJson);
const encodeStringArrayJson = Schema.encodeSync(StringArrayFromJson);

const decodeIsoDateTime = Schema.decodeUnknownSync(IsoDateTime);
const decodeNonNegativeInt = Schema.decodeUnknownSync(NonNegativeInt);
const decodeTrimmedNonEmpty = Schema.decodeUnknownSync(TrimmedNonEmptyString);
const decodeConsentPolicy = Schema.decodeUnknownSync(MemoryConsentPolicy);

interface MemoryItemRow {
  readonly id: string;
  readonly category: string;
  readonly title: string;
  readonly content: string;
  readonly source_kind: string;
  readonly source_ref: string | null;
  readonly approved: number;
  readonly confidence: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ConnectedFolderRow {
  readonly id: string;
  readonly path: string;
  readonly label: string;
  readonly include_globs_json: string;
  readonly last_indexed_at: string | null;
  readonly file_count: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface EditProposalRow {
  readonly id: string;
  readonly category: string;
  readonly title: string;
  readonly content: string;
  readonly evidence_summary: string;
  readonly status: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

interface ConsentSettingsRow {
  readonly id: number;
  readonly policy: string;
  readonly trusted_providers_json: string;
  readonly edit_learning_enabled?: number | null;
  readonly updated_at: string;
}

interface ConsentGrantRow {
  readonly consent_id: string;
  readonly destination: string;
  readonly provider_label: string;
  readonly memory_ids_json: string;
  readonly approved: number;
  readonly single_use: number;
  readonly consumed_at: string | null;
  readonly expires_at: string;
  readonly created_at: string;
}

export interface MemoryConsentGrantRecord {
  readonly consentId: string;
  readonly destination: MemoryOutboundDestination;
  readonly providerLabel: string;
  readonly memoryIds: ReadonlyArray<string>;
  readonly approved: boolean;
  readonly singleUse: boolean;
  readonly consumedAt: string | null;
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface MemoryHubStoreShape {
  readonly listItems: (filter?: {
    readonly category?: MemoryCategory;
    readonly approvedOnly?: boolean;
    readonly search?: string;
  }) => Effect.Effect<ReadonlyArray<MemoryItem>, MemoryHubError>;
  readonly getItem: (id: string) => Effect.Effect<MemoryItem | null, MemoryHubError>;
  readonly upsertItem: (input: {
    readonly id?: string;
    readonly category: MemoryCategory;
    readonly title: string;
    readonly content: string;
    readonly sourceKind: MemorySourceKind;
    readonly sourceRef?: string;
    readonly approved: boolean;
    readonly confidence?: number;
  }) => Effect.Effect<MemoryItem, MemoryHubError>;
  readonly deleteItem: (id: string) => Effect.Effect<boolean, MemoryHubError>;
  readonly listFolders: () => Effect.Effect<ReadonlyArray<MemoryConnectedFolder>, MemoryHubError>;
  readonly getFolderByPath: (
    folderPath: string,
  ) => Effect.Effect<MemoryConnectedFolder | null, MemoryHubError>;
  readonly upsertFolder: (input: {
    readonly id?: string;
    readonly path: string;
    readonly label: string;
    readonly includeGlobs?: ReadonlyArray<string>;
    readonly lastIndexedAt: string | null;
    readonly fileCount: number;
  }) => Effect.Effect<MemoryConnectedFolder, MemoryHubError>;
  readonly removeFolder: (id: string) => Effect.Effect<boolean, MemoryHubError>;
  readonly listEditProposals: (
    status?: EditLearningProposalStatus,
  ) => Effect.Effect<ReadonlyArray<EditLearningProposal>, MemoryHubError>;
  readonly getEditProposal: (
    id: string,
  ) => Effect.Effect<EditLearningProposal | null, MemoryHubError>;
  readonly insertEditProposal: (input: {
    readonly id?: string;
    readonly category: "preferences" | "work";
    readonly title: string;
    readonly content: string;
    readonly evidenceSummary: string;
  }) => Effect.Effect<EditLearningProposal, MemoryHubError>;
  readonly resolveEditProposal: (input: {
    readonly id: string;
    readonly status: "accepted" | "dismissed";
  }) => Effect.Effect<EditLearningProposal | null, MemoryHubError>;
  readonly getConsentSettings: () => Effect.Effect<MemoryConsentSettingsState, MemoryHubError>;
  readonly setConsentSettings: (input: {
    readonly policy: MemoryConsentPolicy;
    readonly trustedProviders: ReadonlyArray<string>;
    readonly editLearningEnabled?: boolean | undefined;
  }) => Effect.Effect<MemoryConsentSettingsState, MemoryHubError>;
  readonly upsertConsentGrant: (input: {
    readonly consentId: string;
    readonly destination: MemoryOutboundDestination;
    readonly providerLabel: string;
    readonly memoryIds: ReadonlyArray<string>;
    readonly approved: boolean;
    readonly singleUse: boolean;
    readonly expiresAt: string;
  }) => Effect.Effect<MemoryConsentGrantRecord, MemoryHubError>;
  readonly getConsentGrant: (
    consentId: string,
  ) => Effect.Effect<MemoryConsentGrantRecord | null, MemoryHubError>;
  readonly consumeConsentGrant: (consentId: string) => Effect.Effect<boolean, MemoryHubError>;
}

export class MemoryHubStore extends Context.Service<MemoryHubStore, MemoryHubStoreShape>()(
  "@alstead/server/memory/MemoryHubStore",
) {}

const wrapDbError = (operation: string) => (cause: unknown) =>
  new MemoryHubError({
    code: "memory_store_error",
    message: `Memory store ${operation} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

function mapItemRow(row: MemoryItemRow): MemoryItem {
  return {
    id: decodeTrimmedNonEmpty(row.id),
    category: row.category as MemoryCategory,
    title: decodeTrimmedNonEmpty(row.title),
    content: row.content,
    sourceKind: row.source_kind as MemorySourceKind,
    ...(row.source_ref !== null ? { sourceRef: row.source_ref } : {}),
    approved: row.approved === 1,
    ...(row.confidence !== null ? { confidence: row.confidence } : {}),
    createdAt: decodeIsoDateTime(row.created_at),
    updatedAt: decodeIsoDateTime(row.updated_at),
  };
}

function mapFolderRow(row: ConnectedFolderRow): MemoryConnectedFolder {
  const globs = decodeStringArrayJson(row.include_globs_json)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return {
    id: decodeTrimmedNonEmpty(row.id),
    path: decodeTrimmedNonEmpty(row.path),
    label: decodeTrimmedNonEmpty(row.label),
    ...(globs.length > 0 ? { includeGlobs: globs.map((g) => decodeTrimmedNonEmpty(g)) } : {}),
    lastIndexedAt: row.last_indexed_at === null ? null : decodeIsoDateTime(row.last_indexed_at),
    fileCount: decodeNonNegativeInt(row.file_count),
  };
}

function mapEditProposalRow(row: EditProposalRow): EditLearningProposal {
  return {
    id: decodeTrimmedNonEmpty(row.id),
    category: row.category === "work" ? "work" : "preferences",
    title: decodeTrimmedNonEmpty(row.title),
    content: row.content,
    evidenceSummary: row.evidence_summary,
    createdAt: decodeIsoDateTime(row.created_at),
    status: row.status as EditLearningProposalStatus,
  };
}

function mapGrantRow(row: ConsentGrantRow): MemoryConsentGrantRecord {
  return {
    consentId: row.consent_id,
    destination: row.destination === "web_search" ? "web_search" : "cloud_provider",
    providerLabel: row.provider_label,
    memoryIds: decodeStringArrayJson(row.memory_ids_json),
    approved: row.approved === 1,
    singleUse: row.single_use === 1,
    consumedAt: row.consumed_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

function normalizeSqlTimestamp(raw: string): string {
  // SQLite datetime('now') produces 'YYYY-MM-DD HH:MM:SS' which may lack 'T' and 'Z'.
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed.replace(" ", "T")}Z`;
  }
  return trimmed;
}

export const makeMemoryHubStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const listItems: MemoryHubStoreShape["listItems"] = (filter) =>
    Effect.gen(function* () {
      const rows = yield* sql<MemoryItemRow>`
        SELECT id, category, title, content, source_kind, source_ref, approved, confidence, created_at, updated_at
        FROM memory_items
        ORDER BY updated_at DESC, id ASC
      `.pipe(Effect.mapError(wrapDbError("listItems")));

      const searchNeedle = filter?.search?.trim().toLowerCase();
      return rows.map(mapItemRow).filter((item) => {
        if (filter?.category !== undefined && item.category !== filter.category) return false;
        if (filter?.approvedOnly === true && !item.approved) return false;
        if (searchNeedle && searchNeedle.length > 0) {
          const haystack = `${item.title}\n${item.content}\n${item.category}`.toLowerCase();
          if (!haystack.includes(searchNeedle)) return false;
        }
        return true;
      });
    });

  const getItem: MemoryHubStoreShape["getItem"] = (id) =>
    sql<MemoryItemRow>`
      SELECT id, category, title, content, source_kind, source_ref, approved, confidence, created_at, updated_at
      FROM memory_items
      WHERE id = ${id}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? mapItemRow(rows[0]) : null)),
      Effect.mapError(wrapDbError("getItem")),
    );

  const upsertItem: MemoryHubStoreShape["upsertItem"] = (input) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      const id =
        input.id?.trim() || `mem_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const existing = yield* getItem(id);
      const createdAt = existing?.createdAt ?? now;
      const title = input.title.trim();
      const sourceRef = input.sourceRef ?? null;
      const confidence = input.confidence ?? null;
      const approvedInt = input.approved ? 1 : 0;

      yield* sql`
        INSERT INTO memory_items (
          id, category, title, content, source_kind, source_ref, approved, confidence, created_at, updated_at
        ) VALUES (
          ${id}, ${input.category}, ${title}, ${input.content}, ${input.sourceKind}, ${sourceRef}, ${approvedInt}, ${confidence}, ${createdAt}, ${now}
        )
        ON CONFLICT(id) DO UPDATE SET
          category = excluded.category,
          title = excluded.title,
          content = excluded.content,
          source_kind = excluded.source_kind,
          source_ref = excluded.source_ref,
          approved = excluded.approved,
          confidence = excluded.confidence,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(wrapDbError("upsertItem")));

      const saved = yield* getItem(id);
      if (saved === null) {
        return yield* new MemoryHubError({
          code: "memory_store_error",
          message: `Failed to reload memory item ${id} after upsert.`,
        });
      }
      return saved;
    });

  const deleteItem: MemoryHubStoreShape["deleteItem"] = (id) =>
    Effect.gen(function* () {
      const existing = yield* getItem(id);
      if (existing === null) return false;
      yield* sql`DELETE FROM memory_items WHERE id = ${id}`.pipe(
        Effect.mapError(wrapDbError("deleteItem")),
      );
      return true;
    });

  const listFolders: MemoryHubStoreShape["listFolders"] = () =>
    sql<ConnectedFolderRow>`
      SELECT id, path, label, include_globs_json, last_indexed_at, file_count, created_at, updated_at
      FROM memory_connected_folders
      ORDER BY updated_at DESC, id ASC
    `.pipe(
      Effect.map((rows) => rows.map(mapFolderRow)),
      Effect.mapError(wrapDbError("listFolders")),
    );

  const getFolderByPath: MemoryHubStoreShape["getFolderByPath"] = (folderPath) =>
    sql<ConnectedFolderRow>`
      SELECT id, path, label, include_globs_json, last_indexed_at, file_count, created_at, updated_at
      FROM memory_connected_folders
      WHERE path = ${folderPath}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? mapFolderRow(rows[0]) : null)),
      Effect.mapError(wrapDbError("getFolderByPath")),
    );

  const upsertFolder: MemoryHubStoreShape["upsertFolder"] = (input) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      const existingByPath = yield* getFolderByPath(input.path);
      const id =
        existingByPath?.id ??
        input.id?.trim() ??
        `fld_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const globsJson = encodeStringArrayJson([...(input.includeGlobs ?? [])]);

      yield* sql`
        INSERT INTO memory_connected_folders (
          id, path, label, include_globs_json, last_indexed_at, file_count, created_at, updated_at
        ) VALUES (
          ${id}, ${input.path}, ${input.label.trim()}, ${globsJson}, ${input.lastIndexedAt}, ${input.fileCount}, ${now}, ${now}
        )
        ON CONFLICT(path) DO UPDATE SET
          label = excluded.label,
          include_globs_json = excluded.include_globs_json,
          last_indexed_at = excluded.last_indexed_at,
          file_count = excluded.file_count,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(wrapDbError("upsertFolder")));

      const saved = yield* getFolderByPath(input.path);
      if (saved === null) {
        return yield* new MemoryHubError({
          code: "memory_store_error",
          message: `Failed to reload connected folder ${input.path} after upsert.`,
        });
      }
      return saved;
    });

  const removeFolder: MemoryHubStoreShape["removeFolder"] = (id) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly id: string }>`
        SELECT id FROM memory_connected_folders WHERE id = ${id} LIMIT 1
      `.pipe(Effect.mapError(wrapDbError("removeFolder")));
      if (rows.length === 0) return false;
      yield* sql`DELETE FROM memory_connected_folders WHERE id = ${id}`.pipe(
        Effect.mapError(wrapDbError("removeFolder")),
      );
      return true;
    });

  const listEditProposals: MemoryHubStoreShape["listEditProposals"] = (status) =>
    Effect.gen(function* () {
      const rows =
        status === undefined
          ? yield* sql<EditProposalRow>`
              SELECT id, category, title, content, evidence_summary, status, created_at, resolved_at
              FROM memory_edit_proposals
              ORDER BY created_at DESC, id ASC
            `.pipe(Effect.mapError(wrapDbError("listEditProposals")))
          : yield* sql<EditProposalRow>`
              SELECT id, category, title, content, evidence_summary, status, created_at, resolved_at
              FROM memory_edit_proposals
              WHERE status = ${status}
              ORDER BY created_at DESC, id ASC
            `.pipe(Effect.mapError(wrapDbError("listEditProposals")));
      return rows.map(mapEditProposalRow);
    });

  const getEditProposal: MemoryHubStoreShape["getEditProposal"] = (id) =>
    sql<EditProposalRow>`
      SELECT id, category, title, content, evidence_summary, status, created_at, resolved_at
      FROM memory_edit_proposals
      WHERE id = ${id}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? mapEditProposalRow(rows[0]) : null)),
      Effect.mapError(wrapDbError("getEditProposal")),
    );

  const insertEditProposal: MemoryHubStoreShape["insertEditProposal"] = (input) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      const id = input.id?.trim() || `ep_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      yield* sql`
        INSERT INTO memory_edit_proposals (
          id, category, title, content, evidence_summary, status, created_at, resolved_at
        ) VALUES (
          ${id}, ${input.category}, ${input.title.trim()}, ${input.content}, ${input.evidenceSummary}, 'pending', ${now}, NULL
        )
      `.pipe(Effect.mapError(wrapDbError("insertEditProposal")));

      const saved = yield* getEditProposal(id);
      if (saved === null) {
        return yield* new MemoryHubError({
          code: "memory_store_error",
          message: `Failed to load edit proposal ${id} after insert.`,
        });
      }
      return saved;
    });

  const resolveEditProposal: MemoryHubStoreShape["resolveEditProposal"] = (input) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      const existing = yield* getEditProposal(input.id);
      if (existing === null) return null;
      yield* sql`
        UPDATE memory_edit_proposals
        SET status = ${input.status}, resolved_at = ${now}
        WHERE id = ${input.id}
      `.pipe(Effect.mapError(wrapDbError("resolveEditProposal")));
      return yield* getEditProposal(input.id);
    });

  const getConsentSettings: MemoryHubStoreShape["getConsentSettings"] = () =>
    Effect.gen(function* () {
      const rows = yield* sql<ConsentSettingsRow>`
        SELECT id, policy, trusted_providers_json, edit_learning_enabled, updated_at
        FROM memory_consent_settings
        WHERE id = 1
        LIMIT 1
      `.pipe(Effect.mapError(wrapDbError("getConsentSettings")));
      const row = rows[0];
      if (!row) {
        const now = yield* nowIso;
        yield* sql`
          INSERT OR IGNORE INTO memory_consent_settings (id, policy, trusted_providers_json, edit_learning_enabled, updated_at)
          VALUES (1, 'ask_always', '[]', 1, ${now})
        `.pipe(Effect.mapError(wrapDbError("getConsentSettings")));
        return {
          policy: "ask_always",
          trustedProviders: [],
          editLearningEnabled: true,
          updatedAt: decodeIsoDateTime(now),
        };
      }
      const trusted = decodeStringArrayJson(row.trusted_providers_json)
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
        .map((p) => decodeTrimmedNonEmpty(p));
      return {
        policy: decodeConsentPolicy(row.policy),
        trustedProviders: trusted,
        editLearningEnabled: row.edit_learning_enabled !== 0,
        updatedAt: decodeIsoDateTime(normalizeSqlTimestamp(row.updated_at)),
      };
    });

  const setConsentSettings: MemoryHubStoreShape["setConsentSettings"] = (input) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      const existing = yield* sql<{ readonly edit_learning_enabled?: number | null }>`
        SELECT edit_learning_enabled FROM memory_consent_settings WHERE id = 1 LIMIT 1
      `.pipe(Effect.mapError(wrapDbError("setConsentSettings")));
      const normalizedProviders = [
        ...new Set(input.trustedProviders.map((p) => p.trim()).filter(Boolean)),
      ];
      const providersJson = encodeStringArrayJson(normalizedProviders);
      const editLearningInt =
        input.editLearningEnabled !== undefined
          ? input.editLearningEnabled
            ? 1
            : 0
          : existing[0]?.edit_learning_enabled === 0
            ? 0
            : 1;
      yield* sql`
        INSERT INTO memory_consent_settings (id, policy, trusted_providers_json, edit_learning_enabled, updated_at)
        VALUES (1, ${input.policy}, ${providersJson}, ${editLearningInt}, ${now})
        ON CONFLICT(id) DO UPDATE SET
          policy = excluded.policy,
          trusted_providers_json = excluded.trusted_providers_json,
          edit_learning_enabled = excluded.edit_learning_enabled,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(wrapDbError("setConsentSettings")));
      return yield* getConsentSettings();
    });

  const upsertConsentGrant: MemoryHubStoreShape["upsertConsentGrant"] = (input) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      const memoryIdsJson = encodeStringArrayJson([...input.memoryIds]);
      const approvedInt = input.approved ? 1 : 0;
      const singleUseInt = input.singleUse ? 1 : 0;
      yield* sql`
        INSERT INTO memory_consent_grants (
          consent_id, destination, provider_label, memory_ids_json, approved, single_use, consumed_at, expires_at, created_at
        ) VALUES (
          ${input.consentId}, ${input.destination}, ${input.providerLabel}, ${memoryIdsJson}, ${approvedInt}, ${singleUseInt}, NULL, ${input.expiresAt}, ${now}
        )
        ON CONFLICT(consent_id) DO UPDATE SET
          destination = excluded.destination,
          provider_label = excluded.provider_label,
          memory_ids_json = excluded.memory_ids_json,
          approved = excluded.approved,
          single_use = excluded.single_use,
          consumed_at = NULL,
          expires_at = excluded.expires_at
      `.pipe(Effect.mapError(wrapDbError("upsertConsentGrant")));
      const saved = yield* getConsentGrant(input.consentId);
      if (saved === null) {
        return yield* new MemoryHubError({
          code: "memory_store_error",
          message: `Failed to reload consent grant ${input.consentId}.`,
        });
      }
      return saved;
    });

  const getConsentGrant: MemoryHubStoreShape["getConsentGrant"] = (consentId) =>
    sql<ConsentGrantRow>`
      SELECT consent_id, destination, provider_label, memory_ids_json, approved, single_use, consumed_at, expires_at, created_at
      FROM memory_consent_grants
      WHERE consent_id = ${consentId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? mapGrantRow(rows[0]) : null)),
      Effect.mapError(wrapDbError("getConsentGrant")),
    );

  const consumeConsentGrant: MemoryHubStoreShape["consumeConsentGrant"] = (consentId) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      const rows = yield* sql<{ readonly consent_id: string }>`
        UPDATE memory_consent_grants
        SET consumed_at = ${now}
        WHERE consent_id = ${consentId}
          AND approved = 1
          AND consumed_at IS NULL
        RETURNING consent_id
      `.pipe(Effect.mapError(wrapDbError("consumeConsentGrant")));
      return rows.length > 0;
    });

  return {
    listItems,
    getItem,
    upsertItem,
    deleteItem,
    listFolders,
    getFolderByPath,
    upsertFolder,
    removeFolder,
    listEditProposals,
    getEditProposal,
    insertEditProposal,
    resolveEditProposal,
    getConsentSettings,
    setConsentSettings,
    upsertConsentGrant,
    getConsentGrant,
    consumeConsentGrant,
  } satisfies MemoryHubStoreShape;
});

export const layer = Layer.effect(MemoryHubStore, makeMemoryHubStore);
