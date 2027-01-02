// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  MEMORY_CATEGORIES,
  type EditLearningProposal,
  type MemoryCategory,
  type MemoryConnectedFolder,
  type MemoryConsentSettingsState,
  MemoryHubError,
  type MemoryHubCheckOutboundPromptInput,
  type MemoryHubCheckOutboundPromptResult,
  type MemoryHubCommitImportInput,
  type MemoryHubCommitImportResult,
  type MemoryHubConnectFolderInput,
  type MemoryHubDeleteItemInput,
  type MemoryHubDeleteItemResult,
  type MemoryHubListEditProposalsInput,
  type MemoryHubListEditProposalsResult,
  type MemoryHubListItemsInput,
  type MemoryHubListItemsResult,
  type MemoryHubOverview,
  type MemoryHubPreviewImportInput,
  type MemoryHubRecordEditSignalInput,
  type MemoryHubRecordEditSignalResult,
  type MemoryHubRemoveFolderInput,
  type MemoryHubRemoveFolderResult,
  type MemoryHubResolveConsentInput,
  type MemoryHubResolveConsentResult,
  type MemoryHubResolveEditProposalInput,
  type MemoryHubResolveEditProposalResult,
  type MemoryHubSetConsentPolicyInput,
  type MemoryHubUpsertItemInput,
  type MemoryImportPreview,
  type MemoryItem,
  type MemorySourceKind,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  hasGitMetadataInPath,
  makeSensitiveHostPathChecker,
} from "../workspace/sensitiveHostPaths.ts";
import * as EditPreferenceLearner from "./EditPreferenceLearner.ts";
import * as MemoryHubStore from "./MemoryHubStore.ts";
import * as MemoryImporter from "./MemoryImporter.ts";
import * as OutboundConsentGate from "./OutboundConsentGate.ts";

const decodeNonNegativeInt = Schema.decodeUnknownSync(NonNegativeInt);
const decodeTrimmedNonEmpty = Schema.decodeUnknownSync(TrimmedNonEmptyString);

export const DEFAULT_TURN_MEMORY_MAX_TOKENS = 1_200;
const FOLDER_INDEX_MAX_DEPTH = 4;
const FOLDER_INDEX_MAX_FILES = 1_000;
const SKIPPED_FOLDER_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "__pycache__",
]);

const SPOOFED_MEMORY_FENCE_PATTERN = /<\/?personal_memory_context\b[^>]*>/gi;

function sanitizeMemoryFenceText(value: string): string {
  return value.replace(SPOOFED_MEMORY_FENCE_PATTERN, "[memory-tag]").trim();
}

export function estimateMemoryTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function tokenizeKeywords(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_+-]+/)
    .filter((token) => token.length >= 3);
  return new Set(tokens);
}

function formatMemoryLine(item: MemoryItem): string {
  const title = sanitizeMemoryFenceText(item.title);
  const content = sanitizeMemoryFenceText(item.content).replace(/\s+/g, " ");
  return `- [${item.category}] ${title}: ${content}`;
}

export interface SelectedTurnMemoryContext {
  readonly items: ReadonlyArray<MemoryItem>;
  readonly formattedContext: string | null;
  readonly estimatedTokens: number;
}

export interface MemoryHubServiceShape {
  readonly getOverview: () => Effect.Effect<MemoryHubOverview, MemoryHubError>;
  readonly listItems: (
    input: MemoryHubListItemsInput,
  ) => Effect.Effect<MemoryHubListItemsResult, MemoryHubError>;
  readonly upsertItem: (
    input: MemoryHubUpsertItemInput,
  ) => Effect.Effect<MemoryItem, MemoryHubError>;
  readonly deleteItem: (
    input: MemoryHubDeleteItemInput,
  ) => Effect.Effect<MemoryHubDeleteItemResult, MemoryHubError>;
  readonly connectFolder: (
    input: MemoryHubConnectFolderInput,
  ) => Effect.Effect<MemoryConnectedFolder, MemoryHubError>;
  readonly removeFolder: (
    input: MemoryHubRemoveFolderInput,
  ) => Effect.Effect<MemoryHubRemoveFolderResult, MemoryHubError>;
  readonly previewImport: (
    input: MemoryHubPreviewImportInput,
  ) => Effect.Effect<MemoryImportPreview, MemoryHubError>;
  readonly commitImport: (
    input: MemoryHubCommitImportInput,
  ) => Effect.Effect<MemoryHubCommitImportResult, MemoryHubError>;
  readonly getConsentPolicy: () => Effect.Effect<MemoryConsentSettingsState, MemoryHubError>;
  readonly setConsentPolicy: (
    input: MemoryHubSetConsentPolicyInput,
  ) => Effect.Effect<MemoryConsentSettingsState, MemoryHubError>;
  readonly checkOutboundPrompt: (
    input: MemoryHubCheckOutboundPromptInput,
  ) => Effect.Effect<MemoryHubCheckOutboundPromptResult, MemoryHubError>;
  readonly resolveConsent: (
    input: MemoryHubResolveConsentInput,
  ) => Effect.Effect<MemoryHubResolveConsentResult, MemoryHubError>;
  readonly listEditProposals: (
    input: MemoryHubListEditProposalsInput,
  ) => Effect.Effect<MemoryHubListEditProposalsResult, MemoryHubError>;
  readonly recordEditSignal: (
    input: MemoryHubRecordEditSignalInput,
  ) => Effect.Effect<MemoryHubRecordEditSignalResult, MemoryHubError>;
  readonly resolveEditProposal: (
    input: MemoryHubResolveEditProposalInput,
  ) => Effect.Effect<MemoryHubResolveEditProposalResult, MemoryHubError>;
  readonly selectContextForTurn: (input: {
    readonly prompt: string;
    readonly includeMemoryIds?: ReadonlyArray<string>;
    readonly maxTokens?: number;
  }) => Effect.Effect<SelectedTurnMemoryContext, MemoryHubError>;
}

export class MemoryHubService extends Context.Service<MemoryHubService, MemoryHubServiceShape>()(
  "@alstead/server/memory/MemoryHubService",
) {}

async function countSafeFolderFiles(
  rootDir: string,
  includeGlobs: ReadonlyArray<string> | undefined,
): Promise<number> {
  const extensions =
    includeGlobs && includeGlobs.length > 0
      ? includeGlobs
          .map((glob) => {
            const match = /\*(\.[a-z0-9]+)$/i.exec(glob.trim());
            return match?.[1]?.toLowerCase() ?? null;
          })
          .filter((ext): ext is string => ext !== null)
      : null;

  let count = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > FOLDER_INDEX_MAX_DEPTH || count >= FOLDER_INDEX_MAX_FILES) return;
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= FOLDER_INDEX_MAX_FILES) break;
      if (entry.isSymbolicLink()) continue;
      if (SKIPPED_FOLDER_NAMES.has(entry.name)) continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (extensions && extensions.length > 0) {
          const ext = NodePath.extname(entry.name).toLowerCase();
          if (!extensions.includes(ext)) continue;
        }
        count += 1;
      }
    }
  }

  await walk(rootDir, 0);
  return count;
}

function sourceKindForImportFormat(format: MemoryHubCommitImportInput["format"]): MemorySourceKind {
  switch (format) {
    case "chatgpt":
      return "chatgpt_import";
    case "claude":
      return "claude_import";
    case "text":
      return "paste_import";
  }
}

export const makeMemoryHubService = Effect.gen(function* () {
  const store = yield* MemoryHubStore.MemoryHubStore;
  const consentGate = yield* OutboundConsentGate.OutboundConsentGate;
  const editLearner = yield* EditPreferenceLearner.EditPreferenceLearner;
  const pathService = yield* Path.Path;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const { isSensitiveHostPath } = makeSensitiveHostPathChecker({
    path: pathService,
    serverConfigOption,
  });

  const selectContextForTurn: MemoryHubServiceShape["selectContextForTurn"] = (input) =>
    Effect.gen(function* () {
      if (input.includeMemoryIds !== undefined && input.includeMemoryIds.length === 0) {
        return {
          items: [],
          formattedContext: null,
          estimatedTokens: 0,
        } satisfies SelectedTurnMemoryContext;
      }

      const approvedItems = yield* store.listItems({ approvedOnly: true });
      const filtered =
        input.includeMemoryIds !== undefined
          ? approvedItems.filter((item) => input.includeMemoryIds!.includes(item.id))
          : approvedItems;

      if (filtered.length === 0) {
        return {
          items: [],
          formattedContext: null,
          estimatedTokens: 0,
        } satisfies SelectedTurnMemoryContext;
      }

      const promptKeywords = tokenizeKeywords(input.prompt);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const maxTokens = input.maxTokens ?? DEFAULT_TURN_MEMORY_MAX_TOKENS;

      const scored = filtered
        .map((item) => {
          const itemKeywords = tokenizeKeywords(`${item.title} ${item.content} ${item.category}`);
          let overlap = 0;
          for (const kw of promptKeywords) {
            if (itemKeywords.has(kw)) overlap += 1;
          }
          const categoryBoost =
            item.category === "preferences" || item.category === "identity" ? 0.5 : 0.25;
          const ageDays = Math.max(0, (nowMs - Date.parse(item.updatedAt)) / (86_400 * 1000));
          const recencyBoost = 1 / (1 + ageDays / 14);
          const score = overlap * 2 + categoryBoost + recencyBoost;
          return { item, score };
        })
        .toSorted(
          (a, b) =>
            b.score - a.score ||
            b.item.updatedAt.localeCompare(a.item.updatedAt) ||
            a.item.id.localeCompare(b.item.id),
        );

      const wrapperOverheadTokens = estimateMemoryTokens(
        "<personal_memory_context>\n\n</personal_memory_context>",
      );
      let usedTokens = wrapperOverheadTokens;
      const selected: MemoryItem[] = [];
      const lines: string[] = [];

      for (const entry of scored) {
        const line = formatMemoryLine(entry.item);
        const lineTokens = estimateMemoryTokens(`${line}\n`);
        if (usedTokens + lineTokens > maxTokens) {
          if (selected.length === 0 && wrapperOverheadTokens + 16 <= maxTokens) {
            // Trim single oversized item to fit within maxTokens
            const availableChars = Math.max(32, (maxTokens - wrapperOverheadTokens) * 4 - 4);
            const clipped = `${line.slice(0, availableChars)}…`;
            lines.push(clipped);
            selected.push(entry.item);
            usedTokens += estimateMemoryTokens(`${clipped}\n`);
          }
          break;
        }
        selected.push(entry.item);
        lines.push(line);
        usedTokens += lineTokens;
      }

      if (selected.length === 0) {
        return {
          items: [],
          formattedContext: null,
          estimatedTokens: 0,
        } satisfies SelectedTurnMemoryContext;
      }

      const formattedContext = `<personal_memory_context>\n${lines.join("\n")}\n</personal_memory_context>`;
      return {
        items: selected,
        formattedContext,
        estimatedTokens: estimateMemoryTokens(formattedContext),
      } satisfies SelectedTurnMemoryContext;
    });

  const getOverview: MemoryHubServiceShape["getOverview"] = () =>
    Effect.gen(function* () {
      const [allItems, connectedFolders, pendingProposals, consentSettings] = yield* Effect.all([
        store.listItems(),
        store.listFolders(),
        editLearner.listProposals("pending"),
        consentGate.getPolicy(),
      ]);

      const counts = new Map<MemoryCategory, number>();
      for (const cat of MEMORY_CATEGORIES) {
        counts.set(cat, 0);
      }
      let approvedItems = 0;
      for (const item of allItems) {
        if (item.approved) approvedItems += 1;
        counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
      }

      return {
        totalItems: decodeNonNegativeInt(allItems.length),
        approvedItems: decodeNonNegativeInt(approvedItems),
        categoryCounts: MEMORY_CATEGORIES.map((category) => ({
          category,
          count: decodeNonNegativeInt(counts.get(category) ?? 0),
        })),
        connectedFolders,
        pendingEditProposals: decodeNonNegativeInt(pendingProposals.length),
        consentPolicy: consentSettings.policy,
        trustedProviders: consentSettings.trustedProviders,
        recentItems: allItems.slice(0, 12),
      } satisfies MemoryHubOverview;
    });

  const listItems: MemoryHubServiceShape["listItems"] = (input) =>
    store
      .listItems({
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.approvedOnly !== undefined ? { approvedOnly: input.approvedOnly } : {}),
        ...(input.search !== undefined ? { search: input.search } : {}),
      })
      .pipe(Effect.map((items) => ({ items }) satisfies MemoryHubListItemsResult));

  const upsertItem: MemoryHubServiceShape["upsertItem"] = (input) =>
    store.upsertItem({
      ...(input.id !== undefined ? { id: input.id } : {}),
      category: input.category,
      title: input.title,
      content: input.content,
      sourceKind: input.sourceKind ?? "manual",
      ...(input.sourceRef !== undefined ? { sourceRef: input.sourceRef } : {}),
      approved: input.approved ?? true,
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
    });

  const deleteItem: MemoryHubServiceShape["deleteItem"] = (input) =>
    store
      .deleteItem(input.id)
      .pipe(
        Effect.map((deleted) => ({ id: input.id, deleted }) satisfies MemoryHubDeleteItemResult),
      );

  const connectFolder: MemoryHubServiceShape["connectFolder"] = (input) =>
    Effect.gen(function* () {
      const candidatePath = input.path.trim();
      if (
        candidatePath.length === 0 ||
        candidatePath.includes("\0") ||
        hasGitMetadataInPath(candidatePath)
      ) {
        return yield* new MemoryHubError({
          code: "invalid_folder_path",
          message: "Connected folder path is invalid or references protected git metadata.",
        });
      }

      if (yield* isSensitiveHostPath(candidatePath)) {
        return yield* new MemoryHubError({
          code: "sensitive_folder_denied",
          message: "Cannot connect a sensitive host directory to Memory Hub.",
        });
      }

      const lstat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(candidatePath),
        catch: (cause) =>
          new MemoryHubError({
            code: "folder_not_found",
            message: `Could not inspect folder: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
      if (lstat.isSymbolicLink()) {
        return yield* new MemoryHubError({
          code: "symlink_folder_denied",
          message: "Cannot connect a symlink directory to Memory Hub.",
        });
      }
      if (!lstat.isDirectory()) {
        return yield* new MemoryHubError({
          code: "not_a_directory",
          message: "Connected folder path must point to a directory.",
        });
      }

      const realPath = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(candidatePath),
        catch: (cause) =>
          new MemoryHubError({
            code: "invalid_folder_path",
            message: `Could not resolve folder path: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
      if (hasGitMetadataInPath(realPath) || (yield* isSensitiveHostPath(realPath))) {
        return yield* new MemoryHubError({
          code: "sensitive_folder_denied",
          message: "Resolved folder path points to a sensitive or protected directory.",
        });
      }

      const fileCount = yield* Effect.tryPromise({
        try: () => countSafeFolderFiles(realPath, input.includeGlobs),
        catch: () =>
          new MemoryHubError({
            code: "folder_index_failed",
            message: "Failed to scan connected folder contents.",
          }),
      });
      const label = input.label?.trim() || NodePath.basename(realPath) || realPath;
      const now = DateTime.formatIso(yield* DateTime.now);

      return yield* store.upsertFolder({
        path: decodeTrimmedNonEmpty(realPath),
        label: decodeTrimmedNonEmpty(label),
        ...(input.includeGlobs !== undefined ? { includeGlobs: input.includeGlobs } : {}),
        lastIndexedAt: now,
        fileCount,
      });
    });

  const removeFolder: MemoryHubServiceShape["removeFolder"] = (input) =>
    store
      .removeFolder(input.id)
      .pipe(
        Effect.map((removed) => ({ id: input.id, removed }) satisfies MemoryHubRemoveFolderResult),
      );

  const previewImport: MemoryHubServiceShape["previewImport"] = (input) =>
    MemoryImporter.previewImport(input).pipe(Effect.provideService(Path.Path, pathService));

  const commitImport: MemoryHubServiceShape["commitImport"] = (input) =>
    Effect.gen(function* () {
      const sourceKind = sourceKindForImportFormat(input.format);
      const created: MemoryItem[] = [];
      for (const candidate of input.accepted) {
        const item = yield* store.upsertItem({
          category: candidate.category,
          title: candidate.title,
          content: candidate.content,
          sourceKind,
          sourceRef: `${input.importId}:${candidate.tempId}`,
          approved: true,
        });
        created.push(item);
      }
      return {
        importedCount: decodeNonNegativeInt(created.length),
        items: created,
      } satisfies MemoryHubCommitImportResult;
    });

  const getConsentPolicy: MemoryHubServiceShape["getConsentPolicy"] = () => consentGate.getPolicy();

  const setConsentPolicy: MemoryHubServiceShape["setConsentPolicy"] = (input) =>
    consentGate.setPolicy({
      policy: input.policy,
      ...(input.trustedProviders !== undefined ? { trustedProviders: input.trustedProviders } : {}),
      ...(input.editLearningEnabled !== undefined
        ? { editLearningEnabled: input.editLearningEnabled }
        : {}),
    });

  const checkOutboundPrompt: MemoryHubServiceShape["checkOutboundPrompt"] = (input) =>
    Effect.gen(function* () {
      const selection = yield* selectContextForTurn({
        prompt: input.prompt,
        ...(input.includeMemoryIds !== undefined
          ? { includeMemoryIds: input.includeMemoryIds }
          : {}),
      });
      return yield* consentGate.checkOutboundPrompt({
        prompt: input.prompt,
        destination: input.destination,
        providerLabel: input.providerLabel,
        selectedItems: selection.items,
      });
    });

  const resolveConsent: MemoryHubServiceShape["resolveConsent"] = (input) =>
    consentGate.resolveConsent(input);

  const listEditProposals: MemoryHubServiceShape["listEditProposals"] = (input) =>
    editLearner
      .listProposals(input.status)
      .pipe(Effect.map((proposals) => ({ proposals }) satisfies MemoryHubListEditProposalsResult));

  const recordEditSignal: MemoryHubServiceShape["recordEditSignal"] = (input) =>
    editLearner.recordEditSignal(input);

  const resolveEditProposal: MemoryHubServiceShape["resolveEditProposal"] = (input) =>
    editLearner.resolveEditProposal(input);

  return {
    getOverview,
    listItems,
    upsertItem,
    deleteItem,
    connectFolder,
    removeFolder,
    previewImport,
    commitImport,
    getConsentPolicy,
    setConsentPolicy,
    checkOutboundPrompt,
    resolveConsent,
    listEditProposals,
    recordEditSignal,
    resolveEditProposal,
    selectContextForTurn,
  } satisfies MemoryHubServiceShape;
});

export const layer = Layer.effect(MemoryHubService, makeMemoryHubService);

export const layerLive = layer.pipe(
  Layer.provideMerge(OutboundConsentGate.layer),
  Layer.provideMerge(EditPreferenceLearner.layer),
  Layer.provideMerge(MemoryHubStore.layer),
);
