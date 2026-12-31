// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  EditLearningProposal,
  MemoryConsentSettingsState,
  MemoryHubOverview,
  MemoryItem,
} from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-1",
  usePrimaryEnvironment: () => ({
    environmentId: "env-1",
    connection: { phase: "connected" },
  }),
}));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <main className={className}>{children}</main>
  ),
}));
vi.mock("../WorkspaceBackButton", () => ({
  WorkspaceBackButton: () => null,
}));
vi.mock("../WorkspaceBreadcrumb", () => ({
  WorkspaceBreadcrumb: ({ children }: { children: React.ReactNode }) => <nav>{children}</nav>,
  WorkspaceBreadcrumbItem: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ children }: { children: React.ReactNode }) => <header>{children}</header>,
}));

import { MemoryHubPage, type MemoryHubRpcClient } from "./MemoryHubPage";

const NOW = "2026-12-30T00:00:00.000Z";

const sampleItem: MemoryItem = {
  id: "mem_1",
  category: "preferences",
  title: "Concise diffs",
  content: "Keep responses concise and structured.",
  sourceKind: "manual",
  approved: true,
  createdAt: NOW,
  updatedAt: NOW,
};

const sampleProposal: EditLearningProposal = {
  id: "ep_1",
  category: "preferences",
  title: "Prefer type aliases",
  content: "Use `type` aliases instead of `interface`.",
  evidenceSummary: "Edited interface to type in types.ts",
  createdAt: NOW,
  status: "pending",
};

const sampleOverview: MemoryHubOverview = {
  totalItems: 1,
  approvedItems: 1,
  categoryCounts: [
    { category: "identity", count: 0 },
    { category: "people", count: 0 },
    { category: "work", count: 0 },
    { category: "preferences", count: 1 },
  ],
  connectedFolders: [],
  pendingEditProposals: 1,
  consentPolicy: "ask_always",
  trustedProviders: [],
  recentItems: [sampleItem],
};

const sampleConsent: MemoryConsentSettingsState = {
  policy: "ask_always",
  trustedProviders: [],
  updatedAt: NOW,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function makeMockRpc(): MemoryHubRpcClient {
  return {
    getOverview: vi.fn(async () => sampleOverview),
    listItems: vi.fn(async () => ({ items: [sampleItem] })),
    upsertItem: vi.fn(async (input) => ({
      ...sampleItem,
      title: input.title,
      content: input.content,
      category: input.category,
    })),
    deleteItem: vi.fn(async (id) => ({ id, deleted: true })),
    connectFolder: vi.fn(async (input) => ({
      id: "fld_1",
      path: input.path,
      label: input.label ?? "Notes",
      lastIndexedAt: NOW,
      fileCount: 3,
    })),
    removeFolder: vi.fn(async (id) => ({ id, removed: true })),
    previewImport: vi.fn(async () => ({
      importId: "imp_1",
      format: "text" as const,
      conversationCount: 1,
      candidates: [],
    })),
    commitImport: vi.fn(async () => ({ importedCount: 0, items: [] })),
    getConsentPolicy: vi.fn(async () => sampleConsent),
    setConsentPolicy: vi.fn(async (input) => ({
      policy: input.policy,
      trustedProviders: input.trustedProviders ?? [],
      updatedAt: NOW,
    })),
    listEditProposals: vi.fn(async () => [sampleProposal]),
    resolveEditProposal: vi.fn(async () => ({
      proposal: { ...sampleProposal, status: "accepted" as const },
      createdMemoryItem: sampleItem,
    })),
  };
}

describe("MemoryHubPage", () => {
  it("renders privacy banner, 4 tabs, Brain Map, and supports switching tabs and updating consent policy", async () => {
    const rpc = makeMockRpc();

    await act(async () => {
      root.render(<MemoryHubPage rpcClient={rpc} />);
    });

    expect(container.textContent).toContain("Local-first Personal Intelligence");
    expect(container.textContent).toContain("Memory Brain Map");
    expect(container.textContent).toContain("Prefer type aliases");

    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.replace(/\d+$/, "").trim())).toEqual([
      "Overview",
      "Style & About Me",
      "Connected Folders",
      "Learning Sources",
    ]);

    // Switch to Style & About Me tab
    await act(async () => {
      (tabs[1] as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain("Concise diffs");

    // Switch to Connected Folders tab
    await act(async () => {
      (tabs[2] as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain("Connect a local folder");

    // Switch to Learning Sources tab and change consent policy
    await act(async () => {
      (tabs[3] as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain("Outbound cloud & web-search consent policy");

    const neverSendBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Never send memories"),
    );
    await act(async () => {
      neverSendBtn?.click();
    });
    expect(rpc.setConsentPolicy).toHaveBeenCalledWith({
      policy: "never_send_memories",
      trustedProviders: [],
    });
  });
});
