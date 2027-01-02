import {
  MEMORY_CATEGORIES,
  MEMORY_HUB_WS_METHODS,
  type EditLearningProposal,
  type EnvironmentId,
  type MemoryCategory,
  type MemoryConnectedFolder,
  type MemoryConsentPolicy,
  type MemoryConsentSettingsState,
  type MemoryHubCommitImportInput,
  type MemoryHubCommitImportResult,
  type MemoryHubConnectFolderInput,
  type MemoryHubDeleteItemResult,
  type MemoryHubListItemsInput,
  type MemoryHubListItemsResult,
  type MemoryHubOverview,
  type MemoryHubPreviewImportInput,
  type MemoryHubRemoveFolderResult,
  type MemoryHubResolveEditProposalInput,
  type MemoryHubResolveEditProposalResult,
  type MemoryHubSetConsentPolicyInput,
  type MemoryHubUpsertItemInput,
  type MemoryImportPreview,
  type MemoryItem,
} from "@alstead/contracts";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import {
  BrainIcon,
  FolderIcon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { WorkspaceBackButton } from "../WorkspaceBackButton";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { EditPreferenceProposalsCard } from "./EditPreferenceProposalsCard";
import { MemoryBrainMap } from "./MemoryBrainMap";
import { MemoryImportDialog } from "./MemoryImportDialog";

const getOverviewCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:overview",
  tag: MEMORY_HUB_WS_METHODS.memoryHubGetOverview,
});
const listItemsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:list-items",
  tag: MEMORY_HUB_WS_METHODS.memoryHubListItems,
});
const upsertItemCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:upsert-item",
  tag: MEMORY_HUB_WS_METHODS.memoryHubUpsertItem,
});
const deleteItemCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:delete-item",
  tag: MEMORY_HUB_WS_METHODS.memoryHubDeleteItem,
});
const connectFolderCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:connect-folder",
  tag: MEMORY_HUB_WS_METHODS.memoryHubConnectFolder,
});
const removeFolderCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:remove-folder",
  tag: MEMORY_HUB_WS_METHODS.memoryHubRemoveFolder,
});
const previewImportCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:preview-import",
  tag: MEMORY_HUB_WS_METHODS.memoryHubPreviewImport,
});
const commitImportCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:commit-import",
  tag: MEMORY_HUB_WS_METHODS.memoryHubCommitImport,
});
const getConsentPolicyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:get-consent-policy",
  tag: MEMORY_HUB_WS_METHODS.memoryHubGetConsentPolicy,
});
const setConsentPolicyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:set-consent-policy",
  tag: MEMORY_HUB_WS_METHODS.memoryHubSetConsentPolicy,
});
const listEditProposalsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:list-edit-proposals",
  tag: MEMORY_HUB_WS_METHODS.memoryHubListEditProposals,
});
const resolveEditProposalCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "memory-hub:resolve-edit-proposal",
  tag: MEMORY_HUB_WS_METHODS.memoryHubResolveEditProposal,
});

export interface MemoryHubRpcClient {
  readonly getOverview: () => Promise<MemoryHubOverview>;
  readonly listItems: (input: MemoryHubListItemsInput) => Promise<MemoryHubListItemsResult>;
  readonly upsertItem: (input: MemoryHubUpsertItemInput) => Promise<MemoryItem>;
  readonly deleteItem: (id: string) => Promise<MemoryHubDeleteItemResult>;
  readonly connectFolder: (input: MemoryHubConnectFolderInput) => Promise<MemoryConnectedFolder>;
  readonly removeFolder: (id: string) => Promise<MemoryHubRemoveFolderResult>;
  readonly previewImport: (input: MemoryHubPreviewImportInput) => Promise<MemoryImportPreview>;
  readonly commitImport: (
    input: MemoryHubCommitImportInput,
  ) => Promise<MemoryHubCommitImportResult>;
  readonly getConsentPolicy: () => Promise<MemoryConsentSettingsState>;
  readonly setConsentPolicy: (
    input: MemoryHubSetConsentPolicyInput,
  ) => Promise<MemoryConsentSettingsState>;
  readonly listEditProposals: () => Promise<ReadonlyArray<EditLearningProposal>>;
  readonly resolveEditProposal: (
    input: MemoryHubResolveEditProposalInput,
  ) => Promise<MemoryHubResolveEditProposalResult>;
}

export type MemoryHubTab = "overview" | "memories" | "folders" | "learning";

const TAB_LABELS: ReadonlyArray<{ readonly id: MemoryHubTab; readonly label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "memories", label: "Style & About Me" },
  { id: "folders", label: "Connected Folders" },
  { id: "learning", label: "Learning Sources" },
];

const CONSENT_POLICIES: ReadonlyArray<{
  readonly policy: MemoryConsentPolicy;
  readonly label: string;
  readonly description: string;
}> = [
  {
    policy: "ask_always",
    label: "Ask always",
    description:
      "Prompt before including any personal memory in cloud provider turns or web searches.",
  },
  {
    policy: "allow_trusted_search",
    label: "Allow trusted search",
    description:
      "Allow web search and explicitly trusted providers while still asking for untrusted cloud providers.",
  },
  {
    policy: "never_send_memories",
    label: "Never send memories",
    description:
      "Keep all memories strictly local; automatically strip them from any cloud or web-search turn.",
  },
];

function unwrapAtomResult<A>(
  result:
    | { readonly _tag: "Success"; readonly value: A }
    | Parameters<typeof isAtomCommandInterrupted>[0],
): A {
  if (result._tag === "Success") {
    return result.value as A;
  }
  if (isAtomCommandInterrupted(result)) {
    throw new Error("Memory Hub request was interrupted.");
  }
  const error = squashAtomCommandFailure(result);
  throw new Error(
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : "Memory Hub request failed.",
  );
}

function useLiveMemoryHubRpcClient(environmentId: EnvironmentId | null): MemoryHubRpcClient | null {
  const runOverview = useAtomCommand(getOverviewCommand, { reportFailure: false });
  const runListItems = useAtomCommand(listItemsCommand, { reportFailure: false });
  const runUpsertItem = useAtomCommand(upsertItemCommand, { reportFailure: false });
  const runDeleteItem = useAtomCommand(deleteItemCommand, { reportFailure: false });
  const runConnectFolder = useAtomCommand(connectFolderCommand, { reportFailure: false });
  const runRemoveFolder = useAtomCommand(removeFolderCommand, { reportFailure: false });
  const runPreviewImport = useAtomCommand(previewImportCommand, { reportFailure: false });
  const runCommitImport = useAtomCommand(commitImportCommand, { reportFailure: false });
  const runGetConsentPolicy = useAtomCommand(getConsentPolicyCommand, { reportFailure: false });
  const runSetConsentPolicy = useAtomCommand(setConsentPolicyCommand, { reportFailure: false });
  const runListEditProposals = useAtomCommand(listEditProposalsCommand, { reportFailure: false });
  const runResolveEditProposal = useAtomCommand(resolveEditProposalCommand, {
    reportFailure: false,
  });

  return useMemo(() => {
    if (environmentId === null) return null;
    return {
      getOverview: async () => unwrapAtomResult(await runOverview({ environmentId, input: {} })),
      listItems: async (input) => unwrapAtomResult(await runListItems({ environmentId, input })),
      upsertItem: async (input) => unwrapAtomResult(await runUpsertItem({ environmentId, input })),
      deleteItem: async (id) =>
        unwrapAtomResult(
          await runDeleteItem({
            environmentId,
            input: { id },
          }),
        ),
      connectFolder: async (input) =>
        unwrapAtomResult(await runConnectFolder({ environmentId, input })),
      removeFolder: async (id) =>
        unwrapAtomResult(
          await runRemoveFolder({
            environmentId,
            input: { id },
          }),
        ),
      previewImport: async (input) =>
        unwrapAtomResult(await runPreviewImport({ environmentId, input })),
      commitImport: async (input) =>
        unwrapAtomResult(await runCommitImport({ environmentId, input })),
      getConsentPolicy: async () =>
        unwrapAtomResult(await runGetConsentPolicy({ environmentId, input: {} })),
      setConsentPolicy: async (input) =>
        unwrapAtomResult(await runSetConsentPolicy({ environmentId, input })),
      listEditProposals: async () =>
        unwrapAtomResult(await runListEditProposals({ environmentId, input: {} })).proposals,
      resolveEditProposal: async (input) =>
        unwrapAtomResult(await runResolveEditProposal({ environmentId, input })),
    };
  }, [
    environmentId,
    runCommitImport,
    runConnectFolder,
    runDeleteItem,
    runGetConsentPolicy,
    runListEditProposals,
    runListItems,
    runOverview,
    runPreviewImport,
    runRemoveFolder,
    runResolveEditProposal,
    runSetConsentPolicy,
    runUpsertItem,
  ]);
}

export interface MemoryHubPageProps {
  readonly rpcClient?: MemoryHubRpcClient | null;
}

export function MemoryHubPage({ rpcClient: injectedClient }: MemoryHubPageProps = {}) {
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentId =
    primaryEnvironment?.connection.phase === "connected" ? primaryEnvironment.environmentId : null;
  const liveClient = useLiveMemoryHubRpcClient(injectedClient === undefined ? environmentId : null);
  const client = injectedClient !== undefined ? injectedClient : liveClient;

  const [activeTab, setActiveTab] = useState<MemoryHubTab>("overview");
  const [overview, setOverview] = useState<MemoryHubOverview | null>(null);
  const [items, setItems] = useState<ReadonlyArray<MemoryItem>>([]);
  const [proposals, setProposals] = useState<ReadonlyArray<EditLearningProposal>>([]);
  const [consentSettings, setConsentSettings] = useState<MemoryConsentSettingsState | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [selectedCategory, setSelectedCategory] = useState<MemoryCategory | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [approvedOnly, setApprovedOnly] = useState(false);

  // Add / edit memory dialog state
  const [memoryDialogOpen, setMemoryDialogOpen] = useState(false);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [draftCategory, setDraftCategory] = useState<MemoryCategory>("preferences");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [draftApproved, setDraftApproved] = useState(true);
  const [savingMemory, setSavingMemory] = useState(false);

  // Import dialog state
  const [importDialogOpen, setImportDialogOpen] = useState(false);

  // Connect folder form state
  const [folderPath, setFolderPath] = useState("");
  const [folderLabel, setFolderLabel] = useState("");
  const [folderGlobs, setFolderGlobs] = useState("*.md, *.txt");
  const [connectingFolder, setConnectingFolder] = useState(false);

  // Edit proposal & consent busy state
  const [resolvingProposalId, setResolvingProposalId] = useState<string | null>(null);
  const [newTrustedProvider, setNewTrustedProvider] = useState("");

  const refreshAll = useCallback(async () => {
    if (!client) return;
    setLoading(true);
    setErrorMessage(null);
    try {
      const [nextOverview, nextItems, nextProposals, nextConsent] = await Promise.all([
        client.getOverview(),
        client.listItems({}),
        client.listEditProposals(),
        client.getConsentPolicy(),
      ]);
      setOverview(nextOverview);
      setItems(nextItems.items);
      setProposals(nextProposals);
      setConsentSettings(nextConsent);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to load Memory Hub state.");
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const filteredItems = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (selectedCategory !== null && item.category !== selectedCategory) return false;
      if (approvedOnly && !item.approved) return false;
      if (needle.length > 0) {
        const hay = `${item.title}\n${item.content}\n${item.category}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [approvedOnly, items, searchQuery, selectedCategory]);

  const openNewMemoryDialog = (presetCategory?: MemoryCategory) => {
    setEditingItemId(null);
    setDraftCategory(presetCategory ?? selectedCategory ?? "preferences");
    setDraftTitle("");
    setDraftContent("");
    setDraftApproved(true);
    setMemoryDialogOpen(true);
  };

  const openEditMemoryDialog = (item: MemoryItem) => {
    setEditingItemId(item.id);
    setDraftCategory(item.category);
    setDraftTitle(item.title);
    setDraftContent(item.content);
    setDraftApproved(item.approved);
    setMemoryDialogOpen(true);
  };

  const handleSaveMemory = async () => {
    if (!client || draftTitle.trim().length === 0) return;
    setSavingMemory(true);
    setErrorMessage(null);
    try {
      await client.upsertItem({
        ...(editingItemId !== null ? { id: editingItemId } : {}),
        category: draftCategory,
        title: draftTitle.trim(),
        content: draftContent,
        approved: draftApproved,
      });
      setMemoryDialogOpen(false);
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to save memory.");
    } finally {
      setSavingMemory(false);
    }
  };

  const handleToggleApproved = async (item: MemoryItem) => {
    if (!client) return;
    try {
      await client.upsertItem({
        id: item.id,
        category: item.category,
        title: item.title,
        content: item.content,
        sourceKind: item.sourceKind,
        approved: !item.approved,
      });
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to update memory.");
    }
  };

  const handleDeleteMemory = async (id: string) => {
    if (!client) return;
    try {
      await client.deleteItem(id);
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to delete memory.");
    }
  };

  const handleConnectFolder = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!client || folderPath.trim().length === 0) return;
    setConnectingFolder(true);
    setErrorMessage(null);
    try {
      const globs = folderGlobs
        .split(",")
        .map((g) => g.trim())
        .filter((g) => g.length > 0);
      await client.connectFolder({
        path: folderPath.trim(),
        ...(folderLabel.trim().length > 0 ? { label: folderLabel.trim() } : {}),
        ...(globs.length > 0 ? { includeGlobs: globs } : {}),
      });
      setFolderPath("");
      setFolderLabel("");
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to connect folder.");
    } finally {
      setConnectingFolder(false);
    }
  };

  const handleRemoveFolder = async (id: string) => {
    if (!client) return;
    try {
      await client.removeFolder(id);
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to remove folder.");
    }
  };

  const handleResolveProposal = async (id: string, decision: "accept" | "dismiss") => {
    if (!client) return;
    setResolvingProposalId(id);
    setErrorMessage(null);
    try {
      await client.resolveEditProposal({
        id,
        decision,
      });
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to resolve proposal.");
    } finally {
      setResolvingProposalId(null);
    }
  };

  const handlePolicyChange = async (policy: MemoryConsentPolicy) => {
    if (!client) return;
    setErrorMessage(null);
    try {
      const updated = await client.setConsentPolicy({
        policy,
        trustedProviders: consentSettings?.trustedProviders ?? [],
        editLearningEnabled: consentSettings?.editLearningEnabled ?? true,
      });
      setConsentSettings(updated);
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to update consent policy.");
    }
  };

  const handleToggleEditLearning = async (enabled: boolean) => {
    if (!client) return;
    setErrorMessage(null);
    try {
      const updated = await client.setConsentPolicy({
        policy: consentSettings?.policy ?? "ask_always",
        trustedProviders: consentSettings?.trustedProviders ?? [],
        editLearningEnabled: enabled,
      });
      setConsentSettings(updated);
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Failed to update edit-preference learning setting.",
      );
    }
  };

  const handleAddTrustedProvider = async () => {
    if (!client || !consentSettings || newTrustedProvider.trim().length === 0) return;
    const next = [...new Set([...consentSettings.trustedProviders, newTrustedProvider.trim()])];
    try {
      const updated = await client.setConsentPolicy({
        policy: consentSettings.policy,
        trustedProviders: next,
      });
      setConsentSettings(updated);
      setNewTrustedProvider("");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to add trusted provider.");
    }
  };

  const handleRemoveTrustedProvider = async (provider: string) => {
    if (!client || !consentSettings) return;
    const next = consentSettings.trustedProviders.filter((p) => p !== provider);
    try {
      const updated = await client.setConsentPolicy({
        policy: consentSettings.policy,
        trustedProviders: next,
      });
      setConsentSettings(updated);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "Failed to remove trusted provider.",
      );
    }
  };

  if (!client) {
    return (
      <SidebarInset className="h-dvh min-h-0 min-w-0 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <WorkspacePageHeader electron={isElectron} className="bg-background">
            <WorkspaceBackButton />
            <WorkspaceBreadcrumb ariaLabel="Memory Hub" className="min-w-0 flex-1 overflow-hidden">
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">Memory Hub</h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
          </WorkspacePageHeader>
          <p className="p-6 text-sm text-muted-foreground">
            Connect to a computer to open your local Memory Hub.
          </p>
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="h-dvh min-h-0 min-w-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="bg-background">
          <WorkspaceBackButton />
          <WorkspaceBreadcrumb ariaLabel="Memory Hub" className="min-w-0 flex-1 overflow-hidden">
            <WorkspaceBreadcrumbItem current>
              <span className="flex items-center gap-1.5 truncate">
                <BrainIcon className="size-4 text-primary" />
                <h1 className="truncate">Memory Hub</h1>
              </span>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
            <Button
              size="sm"
              variant="ghost"
              disabled={loading}
              aria-label="Refresh Memory Hub"
              onClick={() => void refreshAll()}
            >
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            </Button>
            <Button size="sm" variant="outline" onClick={() => setImportDialogOpen(true)}>
              <UploadIcon className="mr-1.5 size-3.5" />
              Bring in past conversations
            </Button>
            <Button size="sm" variant="default" onClick={() => openNewMemoryDialog()}>
              <PlusIcon className="mr-1.5 size-3.5" />
              Add a memory
            </Button>
          </div>
        </WorkspacePageHeader>

        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-6 py-5">
          <div className="mx-auto max-w-5xl space-y-5">
            {/* Local-first privacy banner */}
            <div
              role="note"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-success/30 bg-success/8 px-4 py-3 text-xs"
            >
              <div className="flex items-center gap-2.5">
                <LockIcon className="size-4 shrink-0 text-success-foreground" />
                <p className="text-foreground">
                  <strong>Local-first Personal Intelligence</strong> — Stored locally in Workshop
                  SQLite on this computer. Never sent to cloud analytics or third-party models
                  without your explicit consent.
                </p>
              </div>
              <Badge variant="outline" size="sm">
                Policy: {consentSettings?.policy ?? overview?.consentPolicy ?? "ask_always"}
              </Badge>
            </div>

            {errorMessage ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
              >
                {errorMessage}
              </div>
            ) : null}

            {/* 4 Sub-tabs */}
            <div
              role="tablist"
              aria-label="Memory Hub sections"
              className="flex flex-wrap items-center gap-1.5 border-b border-border/80 pb-2"
            >
              {TAB_LABELS.map((tab) => {
                const selected = activeTab === tab.id;
                const badgeCount =
                  tab.id === "learning"
                    ? proposals.filter((p) => p.status === "pending").length
                    : tab.id === "folders"
                      ? (overview?.connectedFolders.length ?? 0)
                      : tab.id === "memories"
                        ? items.length
                        : null;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setActiveTab(tab.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                      selected
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <span>{tab.label}</span>
                    {badgeCount !== null ? (
                      <span
                        className={cn(
                          "rounded-full px-1.5 py-0.5 text-3xs",
                          selected ? "bg-primary-foreground/20" : "bg-muted text-foreground",
                        )}
                      >
                        {badgeCount}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {activeTab === "overview" ? (
              <div className="space-y-5">
                <MemoryBrainMap
                  categoryCounts={overview?.categoryCounts ?? []}
                  selectedCategory={selectedCategory}
                  onSelectCategory={(cat) => {
                    setSelectedCategory(cat);
                    if (cat !== null) {
                      setActiveTab("memories");
                    }
                  }}
                />

                <div className="grid gap-3 sm:grid-cols-4">
                  <div className="rounded-xl border border-border/80 bg-card/60 p-3.5">
                    <div className="text-2xs text-muted-foreground">Total memories</div>
                    <div className="mt-1 text-xl font-semibold text-foreground">
                      {overview?.totalItems ?? items.length}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border/80 bg-card/60 p-3.5">
                    <div className="text-2xs text-muted-foreground">Active & approved</div>
                    <div className="mt-1 text-xl font-semibold text-foreground">
                      {overview?.approvedItems ?? items.filter((i) => i.approved).length}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border/80 bg-card/60 p-3.5">
                    <div className="text-2xs text-muted-foreground">Connected folders</div>
                    <div className="mt-1 text-xl font-semibold text-foreground">
                      {overview?.connectedFolders.length ?? 0}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border/80 bg-card/60 p-3.5">
                    <div className="text-2xs text-muted-foreground">Pending proposals</div>
                    <div className="mt-1 text-xl font-semibold text-foreground">
                      {proposals.filter((p) => p.status === "pending").length}
                    </div>
                  </div>
                </div>

                <EditPreferenceProposalsCard
                  proposals={proposals}
                  resolvingId={resolvingProposalId}
                  onResolve={handleResolveProposal}
                />

                <section className="rounded-xl border border-border/80 bg-card/60 p-4">
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-foreground">Recent memories</h3>
                    <Button size="xs" variant="ghost" onClick={() => setActiveTab("memories")}>
                      View all
                    </Button>
                  </div>
                  {items.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No memories yet. Add one manually or import past ChatGPT/Claude conversations.
                    </p>
                  ) : (
                    <ul className="space-y-2">
                      {items.slice(0, 5).map((item) => (
                        <li
                          key={item.id}
                          className="flex items-start justify-between gap-3 rounded-lg border border-border/60 bg-background/70 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-foreground">{item.title}</span>
                              <Badge variant="outline" size="sm">
                                <span className="capitalize">{item.category}</span>
                              </Badge>
                            </div>
                            <p className="mt-0.5 truncate text-muted-foreground">{item.content}</p>
                          </div>
                          <Badge variant={item.approved ? "secondary" : "outline"} size="sm">
                            {item.approved ? "Approved" : "Paused"}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            ) : null}

            {activeTab === "memories" ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant={selectedCategory === null ? "default" : "outline"}
                      onClick={() => setSelectedCategory(null)}
                    >
                      All
                    </Button>
                    {MEMORY_CATEGORIES.map((category) => (
                      <Button
                        key={category}
                        size="xs"
                        variant={selectedCategory === category ? "default" : "outline"}
                        onClick={() =>
                          setSelectedCategory(selectedCategory === category ? null : category)
                        }
                      >
                        <span className="capitalize">{category}</span>
                      </Button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search memories…"
                      aria-label="Search memories"
                      size="sm"
                      className="w-52"
                    />
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={approvedOnly}
                        onChange={(e) => setApprovedOnly(e.target.checked)}
                      />
                      Approved only
                    </label>
                  </div>
                </div>

                {filteredItems.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
                    No matching memories found.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {filteredItems.map((item) => (
                      <article
                        key={item.id}
                        className="rounded-xl border border-border/80 bg-card/60 p-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h4 className="text-sm font-semibold text-foreground">
                                {item.title}
                              </h4>
                              <Badge variant="outline" size="sm">
                                <span className="capitalize">{item.category}</span>
                              </Badge>
                              <Badge variant="secondary" size="sm">
                                {item.sourceKind.replace("_", " ")}
                              </Badge>
                            </div>
                            <p className="mt-1.5 whitespace-pre-wrap text-xs text-foreground/90">
                              {item.content}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant={item.approved ? "secondary" : "outline"}
                              onClick={() => void handleToggleApproved(item)}
                            >
                              {item.approved ? "Approved" : "Paused"}
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => openEditMemoryDialog(item)}
                            >
                              Edit
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              aria-label={`Delete ${item.title}`}
                              onClick={() => void handleDeleteMemory(item.id)}
                            >
                              <Trash2Icon className="size-3.5 text-destructive" />
                            </Button>
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {activeTab === "folders" ? (
              <div className="space-y-4">
                <form
                  onSubmit={(e) => void handleConnectFolder(e)}
                  className="rounded-xl border border-border/80 bg-card/60 p-4 space-y-3"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">
                      Connect a local folder
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      Read-only context indexing for local notes or documentation directories.
                      Sensitive paths, symlinks, and .git metadata are automatically blocked.
                    </p>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Input
                      value={folderPath}
                      onChange={(e) => setFolderPath(e.target.value)}
                      placeholder="/Users/you/Documents/Notes"
                      aria-label="Folder path"
                      size="sm"
                    />
                    <Input
                      value={folderLabel}
                      onChange={(e) => setFolderLabel(e.target.value)}
                      placeholder="Display label (optional)"
                      aria-label="Folder label"
                      size="sm"
                    />
                    <Input
                      value={folderGlobs}
                      onChange={(e) => setFolderGlobs(e.target.value)}
                      placeholder="*.md, *.txt"
                      aria-label="Include globs"
                      size="sm"
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={connectingFolder || folderPath.trim().length === 0}
                    >
                      <FolderIcon className="mr-1.5 size-3.5" />
                      {connectingFolder ? "Connecting…" : "Connect folder"}
                    </Button>
                  </div>
                </form>

                <div className="space-y-2.5">
                  {(overview?.connectedFolders ?? []).length === 0 ? (
                    <p className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                      No local folders connected yet.
                    </p>
                  ) : (
                    (overview?.connectedFolders ?? []).map((folder) => (
                      <div
                        key={folder.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/60 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <FolderIcon className="size-4 text-primary" />
                            <span className="text-sm font-medium text-foreground">
                              {folder.label}
                            </span>
                            <Badge variant="outline" size="sm">
                              {folder.fileCount} files
                            </Badge>
                          </div>
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">
                            {folder.path}
                          </p>
                        </div>
                        <Button
                          size="xs"
                          variant="destructive-outline"
                          onClick={() => void handleRemoveFolder(folder.id)}
                        >
                          Remove
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : null}

            {activeTab === "learning" ? (
              <div className="space-y-5">
                <section className="rounded-xl border border-border/80 bg-card/60 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <SparklesIcon className="size-4 text-primary" />
                        <h3 className="text-sm font-semibold text-foreground">
                          Conversation imports
                        </h3>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Import ChatGPT (`conversations.json` / `.zip`), Claude
                        (`conversations.json`), or pasted summaries with candidate review before
                        saving.
                      </p>
                    </div>
                    <Button size="sm" variant="outline" onClick={() => setImportDialogOpen(true)}>
                      <UploadIcon className="mr-1.5 size-3.5" />
                      Bring in past conversations
                    </Button>
                  </div>
                </section>

                <section
                  aria-label="Edit-preference learning"
                  className="rounded-xl border border-border/80 bg-card/60 p-4"
                >
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-foreground">
                        Edit-preference learning
                      </h3>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Detect recurring style or coding conventions when you edit agent outputs and
                        propose them for review before saving to Memory Hub.
                      </p>
                    </div>
                    <Switch
                      checked={consentSettings?.editLearningEnabled !== false}
                      disabled={!client}
                      onCheckedChange={(checked) => void handleToggleEditLearning(Boolean(checked))}
                      aria-label="Enable edit-preference learning"
                    />
                  </div>
                </section>

                <EditPreferenceProposalsCard
                  proposals={proposals}
                  resolvingId={resolvingProposalId}
                  showEmpty
                  onResolve={handleResolveProposal}
                />

                <section
                  aria-label="Outbound consent policy"
                  className="rounded-xl border border-border/80 bg-card/60 p-4 space-y-4"
                >
                  <div className="flex items-center gap-2">
                    <ShieldCheckIcon className="size-4 text-success-foreground" />
                    <div>
                      <h3 className="text-sm font-semibold text-foreground">
                        Outbound cloud & web-search consent policy
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        Controls when local memories may accompany turns sent to cloud frontier
                        models or web search.
                      </p>
                    </div>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-3">
                    {CONSENT_POLICIES.map((option) => {
                      const active = (consentSettings?.policy ?? "ask_always") === option.policy;
                      return (
                        <button
                          key={option.policy}
                          type="button"
                          aria-pressed={active}
                          onClick={() => void handlePolicyChange(option.policy)}
                          className={cn(
                            "rounded-lg border p-3 text-left transition-colors",
                            active
                              ? "border-primary bg-primary/8"
                              : "border-border/70 bg-background/60 hover:bg-muted/50",
                          )}
                        >
                          <div className="text-xs font-semibold text-foreground">
                            {option.label}
                          </div>
                          <p className="mt-1 text-2xs text-muted-foreground">
                            {option.description}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  <div className="space-y-2 border-t border-border/60 pt-3">
                    <div className="text-xs font-medium text-foreground">Trusted providers</div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(consentSettings?.trustedProviders ?? []).length === 0 ? (
                        <span className="text-xs text-muted-foreground">
                          No trusted cloud providers yet.
                        </span>
                      ) : (
                        (consentSettings?.trustedProviders ?? []).map((provider) => (
                          <Badge key={provider} variant="secondary">
                            <span>{provider}</span>
                            <button
                              type="button"
                              aria-label={`Remove trusted provider ${provider}`}
                              onClick={() => void handleRemoveTrustedProvider(provider)}
                              className="ml-1 text-muted-foreground hover:text-foreground"
                            >
                              ×
                            </button>
                          </Badge>
                        ))
                      )}
                    </div>
                    <div className="flex items-center gap-2 pt-1">
                      <Input
                        value={newTrustedProvider}
                        onChange={(e) => setNewTrustedProvider(e.target.value)}
                        placeholder="Add trusted provider (e.g. Claude, web_search)"
                        size="sm"
                        className="max-w-xs"
                      />
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={newTrustedProvider.trim().length === 0}
                        onClick={() => void handleAddTrustedProvider()}
                      >
                        Add trusted
                      </Button>
                    </div>
                  </div>
                </section>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* + Add / Edit a memory dialog */}
      <Dialog open={memoryDialogOpen} onOpenChange={setMemoryDialogOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{editingItemId ? "Edit memory" : "Add a memory"}</DialogTitle>
            <DialogDescription>
              Saved locally in Workshop SQLite and included only when relevant and permitted.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="memory-item-category"
                  className="mb-1 block text-xs font-medium text-foreground"
                >
                  Category
                </label>
                <select
                  id="memory-item-category"
                  value={draftCategory}
                  onChange={(e) => setDraftCategory(e.target.value as MemoryCategory)}
                  className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs capitalize"
                >
                  {MEMORY_CATEGORIES.map((category) => (
                    <option key={category} value={category}>
                      {category}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="memory-item-title"
                  className="mb-1 block text-xs font-medium text-foreground"
                >
                  Title
                </label>
                <Input
                  id="memory-item-title"
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                  placeholder="e.g. TypeScript code style"
                />
              </div>
              <div>
                <label
                  htmlFor="memory-item-content"
                  className="mb-1 block text-xs font-medium text-foreground"
                >
                  Details
                </label>
                <Textarea
                  id="memory-item-content"
                  rows={4}
                  value={draftContent}
                  onChange={(e) => setDraftContent(e.target.value)}
                  placeholder="Describe the preference, role, project, or collaborator context…"
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={draftApproved}
                  onChange={(e) => setDraftApproved(e.target.checked)}
                />
                Approved for active prompt context
              </label>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={savingMemory}
              onClick={() => setMemoryDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={savingMemory || draftTitle.trim().length === 0}
              onClick={() => void handleSaveMemory()}
            >
              {savingMemory ? "Saving…" : "Save memory"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <MemoryImportDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        onPreview={(input) => client.previewImport(input)}
        onCommit={async (input) => {
          const res = await client.commitImport(input);
          await refreshAll();
          return res;
        }}
      />
    </SidebarInset>
  );
}
