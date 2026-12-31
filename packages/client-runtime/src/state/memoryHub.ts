import {
  MEMORY_CATEGORIES,
  MEMORY_HUB_WS_METHODS,
  type MemoryCategory,
  type MemoryHubCommitImportCandidate,
  type MemoryHubCommitImportInput,
  type MemoryHubOverview,
  type MemoryImportPreview,
  type MemoryItem,
} from "@alstead/contracts";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";

export interface MemoryCategoryMeta {
  readonly category: MemoryCategory;
  readonly label: string;
  readonly shortDescription: string;
  readonly hemisphere: "left" | "right";
  readonly accentColor: string;
}

export const MEMORY_CATEGORY_META: Readonly<Record<MemoryCategory, MemoryCategoryMeta>> = {
  identity: {
    category: "identity",
    label: "Identity",
    shortDescription: "Who you are, your background, and core context",
    hemisphere: "left",
    accentColor: "#6366f1",
  },
  people: {
    category: "people",
    label: "People",
    shortDescription: "Collaborators, teammates, and key relationships",
    hemisphere: "left",
    accentColor: "#0ea5e9",
  },
  work: {
    category: "work",
    label: "Work",
    shortDescription: "Active projects, repositories, and technical stack",
    hemisphere: "right",
    accentColor: "#10b981",
  },
  preferences: {
    category: "preferences",
    label: "Preferences",
    shortDescription: "Code conventions, tone, formatting, and workflow rules",
    hemisphere: "right",
    accentColor: "#f59e0b",
  },
};

export interface MemoryBrainNodeState {
  readonly category: MemoryCategory;
  readonly label: string;
  readonly hemisphere: "left" | "right";
  readonly accentColor: string;
  readonly count: number;
  readonly intensity: number;
  readonly lit: boolean;
}

export function computeBrainMapNodes(
  overview: Pick<MemoryHubOverview, "categoryCounts"> | null | undefined,
): ReadonlyArray<MemoryBrainNodeState> {
  const counts = new Map<MemoryCategory, number>();
  for (const entry of overview?.categoryCounts ?? []) {
    counts.set(entry.category, entry.count);
  }
  const maxCount = Math.max(1, ...Array.from(counts.values()));

  return MEMORY_CATEGORIES.map((category) => {
    const meta = MEMORY_CATEGORY_META[category];
    const count = counts.get(category) ?? 0;
    const intensity = count === 0 ? 0.15 : Math.min(1, 0.35 + (count / maxCount) * 0.65);
    return {
      category,
      label: meta.label,
      hemisphere: meta.hemisphere,
      accentColor: meta.accentColor,
      count,
      intensity,
      lit: count > 0,
    };
  });
}

export function filterMemoryItems(
  items: ReadonlyArray<MemoryItem>,
  filter: {
    readonly category?: MemoryCategory | "all";
    readonly approvedOnly?: boolean;
    readonly search?: string;
  },
): ReadonlyArray<MemoryItem> {
  const needle = filter.search?.trim().toLowerCase() ?? "";
  return items.filter((item) => {
    if (filter.category && filter.category !== "all" && item.category !== filter.category) {
      return false;
    }
    if (filter.approvedOnly && !item.approved) {
      return false;
    }
    if (needle.length > 0) {
      const hay = `${item.title}\n${item.content}\n${item.category}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export function buildImportCommitInput(
  preview: MemoryImportPreview,
  selectedTempIds: ReadonlySet<string>,
  overrides?: ReadonlyMap<
    string,
    Partial<Pick<MemoryHubCommitImportCandidate, "category" | "title" | "content">>
  >,
): MemoryHubCommitImportInput {
  const accepted: MemoryHubCommitImportCandidate[] = [];
  for (const candidate of preview.candidates) {
    if (!selectedTempIds.has(candidate.tempId)) continue;
    const patch = overrides?.get(candidate.tempId);
    const title = (patch?.title ?? candidate.title).trim();
    const content = patch?.content ?? candidate.content;
    if (title.length === 0) continue;
    accepted.push({
      tempId: candidate.tempId,
      category: patch?.category ?? candidate.category,
      title: title as MemoryHubCommitImportCandidate["title"],
      content,
    });
  }
  return {
    importId: preview.importId,
    format: preview.format,
    accepted,
  };
}

export function createMemoryHubAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    overviewQuery: createEnvironmentQueryAtomFamily(runtime, {
      label: "memory-hub:overview",
      execute: () => requestGuarded(MEMORY_HUB_WS_METHODS.memoryHubGetOverview, {}),
    }),
    itemsQuery: createEnvironmentQueryAtomFamily(runtime, {
      label: "memory-hub:items",
      execute: (input: {
        readonly category?: MemoryCategory;
        readonly approvedOnly?: boolean;
        readonly search?: string;
      }) => requestGuarded(MEMORY_HUB_WS_METHODS.memoryHubListItems, input),
    }),
    editProposalsQuery: createEnvironmentQueryAtomFamily(runtime, {
      label: "memory-hub:edit-proposals",
      execute: (input: { readonly status?: "pending" | "accepted" | "dismissed" }) =>
        requestGuarded(MEMORY_HUB_WS_METHODS.memoryHubListEditProposals, input),
    }),
    consentPolicyQuery: createEnvironmentQueryAtomFamily(runtime, {
      label: "memory-hub:consent-policy",
      execute: () => requestGuarded(MEMORY_HUB_WS_METHODS.memoryHubGetConsentPolicy, {}),
    }),
    getOverview: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:overview",
      tag: MEMORY_HUB_WS_METHODS.memoryHubGetOverview,
    }),
    listItems: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:list-items",
      tag: MEMORY_HUB_WS_METHODS.memoryHubListItems,
    }),
    upsertItem: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:upsert-item",
      tag: MEMORY_HUB_WS_METHODS.memoryHubUpsertItem,
    }),
    deleteItem: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:delete-item",
      tag: MEMORY_HUB_WS_METHODS.memoryHubDeleteItem,
    }),
    connectFolder: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:connect-folder",
      tag: MEMORY_HUB_WS_METHODS.memoryHubConnectFolder,
    }),
    removeFolder: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:remove-folder",
      tag: MEMORY_HUB_WS_METHODS.memoryHubRemoveFolder,
    }),
    previewImport: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:preview-import",
      tag: MEMORY_HUB_WS_METHODS.memoryHubPreviewImport,
    }),
    commitImport: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:commit-import",
      tag: MEMORY_HUB_WS_METHODS.memoryHubCommitImport,
    }),
    getConsentPolicy: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:get-consent-policy",
      tag: MEMORY_HUB_WS_METHODS.memoryHubGetConsentPolicy,
    }),
    setConsentPolicy: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:set-consent-policy",
      tag: MEMORY_HUB_WS_METHODS.memoryHubSetConsentPolicy,
    }),
    checkOutboundPrompt: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:check-outbound",
      tag: MEMORY_HUB_WS_METHODS.memoryHubCheckOutboundPrompt,
    }),
    resolveConsent: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:resolve-consent",
      tag: MEMORY_HUB_WS_METHODS.memoryHubResolveConsent,
    }),
    listEditProposals: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:list-edit-proposals",
      tag: MEMORY_HUB_WS_METHODS.memoryHubListEditProposals,
    }),
    recordEditSignal: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:record-edit-signal",
      tag: MEMORY_HUB_WS_METHODS.memoryHubRecordEditSignal,
    }),
    resolveEditProposal: createEnvironmentRpcCommand(runtime, {
      label: "memory-hub:cmd:resolve-edit-proposal",
      tag: MEMORY_HUB_WS_METHODS.memoryHubResolveEditProposal,
    }),
  };
}
