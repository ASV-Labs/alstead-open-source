import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import { useParams } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import { safeErrorLogAttributes } from "@alstead/client-runtime/errors";
import type { ScopedThreadRef, RunId } from "@alstead/contracts";
import type { TimestampFormat } from "@alstead/contracts/settings";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleIcon,
  ClipboardCopyIcon,
  Columns2Icon,
  ExternalLinkIcon,
  FolderTreeIcon,
  PilcrowIcon,
  Rows3Icon,
  TextWrapIcon,
} from "lucide-react";
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown } from "lucide";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useCodeViewFileReveal } from "./diffs/useCodeViewFileReveal";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { useFileContextMenuHandler } from "../fileContextMenu";
import { type DraftId } from "../composerDraftStore";
import { openDiffFilePrimaryAction } from "../diffFileActions";
import { useCheckpointDiff } from "~/lib/checkpointDiffState";
import { cn } from "~/lib/utils";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../diffPanelStore";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useTheme } from "../hooks/useTheme";
import {
  buildFileDiffContentVersion,
  buildFileDiffIdentityKey,
  formatFileDiffAsUnifiedPatch,
  getDiffCollapseIconClassName,
  getDiffLineStat,
  getRenderablePatch,
  resolveDiffThemeName,
  resolveFileDiffPath,
} from "../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";
import {
  areAllDiffFilesCollapsed,
  formatDiffAutoCollapseBadge,
  getDiffAutoCollapseReason,
  toggleAllDiffFiles,
  type DiffAutoCollapseReason,
} from "../lib/diffCollapse";
import { isEditableFocused } from "../lib/editableFocus";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { useWorkspaceMutationRefresh } from "../hooks/useWorkspaceMutationRefresh";
import { useProject, useThreadProjection, useThreadShell } from "../state/entities";
import { resolveThreadRouteRef } from "../threadRoutes";
import { useClientSettings, useUpdateClientSettings } from "../hooks/useSettings";
import { formatShortTimestamp } from "../timestampFormat";
import { DiffFilePathCopyButton } from "./DiffFilePathCopyButton";
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from "./DiffPanelShell";
import { DiffStatLabel } from "./chat/DiffStatLabel";
import { AnnotatableCodeView, type AnnotatableCodeViewHandle } from "./diffs/AnnotatableCodeView";
import { DiffFileTree } from "./diffs/DiffFileTree";
import { diffFileTreeEntries } from "./diffs/diffFileTree.logic";
import { Button } from "./ui/button";
import { MorphIcon } from "~/components/MorphIcon";
import { ToggleGroup, Toggle } from "./ui/toggle-group";
import { Switch } from "./ui/switch";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
} from "./ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { serverEnvironment } from "../state/server";
import { reviewEnvironment } from "../state/review";
import { vcsEnvironment } from "../state/vcs";
import { buildBaseRefChoices, filterBaseRefChoices } from "../lib/baseRefChoices";
import { createGitDiffFileContentsLoader } from "../lib/diffFileContents";

import { useReviewFilePatches } from "./diffs/useReviewFilePatches";
import { DiffFileLoadingBoundary } from "./diffs/DiffFileLoadingBoundary";
import { DiffFileStatus } from "./diffs/DiffFileStatus";

type DiffThemeType = "light" | "dark";
const AUTOMATIC_BASE_REF = "__automatic_base_ref__";
const DIFF_FILE_TREE_STORAGE_KEY = "alstead.diffFileTreeOpen";
const DIFF_NAVIGATION_CHORD_TIMEOUT_MS = 750;
export const DIFF_TOGGLE_COLLAPSE_ALL_EVENT = "alstead:diff:toggle-collapse-all";

const selectDiffLayout = (settings: { diffLayout: "stacked" | "split" }) => settings.diffLayout;
const selectWordWrap = (settings: { wordWrap: boolean }) => settings.wordWrap;
const selectDiffIgnoreWhitespace = (settings: { diffIgnoreWhitespace: boolean }) =>
  settings.diffIgnoreWhitespace;
const selectDiffFilesCollapsed = (settings: { diffFilesCollapsed: boolean }) =>
  settings.diffFilesCollapsed;
const selectTimestampFormat = (settings: { timestampFormat: TimestampFormat }) =>
  settings.timestampFormat;
const fileEntryCache = new WeakMap<
  FileDiffMetadata,
  { fileDiff: FileDiffMetadata; fileKey: string; fileVersion: number }
>();

function getCachedFileEntry(fileDiff: FileDiffMetadata) {
  const cached = fileEntryCache.get(fileDiff);
  if (cached) return cached;
  const entry = {
    fileDiff,
    fileKey: buildFileDiffIdentityKey(fileDiff),
    fileVersion: buildFileDiffContentVersion(fileDiff),
  };
  fileEntryCache.set(fileDiff, entry);
  return entry;
}

interface CollapsedDiffFilesState {
  readonly scopeKey: string | null;
  /** Explicit per-file user collapse overrides (`true` = collapsed, `false` = expanded).
   * Newly arriving files without an override inherit `defaultCollapsedDiffFileKeys`
   * so lockfiles and massive diffs added on refresh still auto-collapse without
   * clobbering prior manual toggles. */
  readonly overrides: ReadonlyMap<string, boolean>;
}

interface ViewedDiffFilesState {
  readonly scopeKey: string | null;
  readonly fileKeys: ReadonlySet<string>;
}

interface DiffHunkTarget {
  readonly hunkKey: string;
  readonly fileKey: string;
  readonly filePath: string;
  readonly fileIndex: number;
  readonly lineNumber: number;
  readonly side: "additions" | "deletions";
}

const EMPTY_COLLAPSED_OVERRIDES: ReadonlyMap<string, boolean> = new Map();
const EMPTY_COLLAPSED_DIFF_FILE_KEYS: ReadonlySet<string> = new Set();
const EMPTY_VIEWED_DIFF_FILE_KEYS: ReadonlySet<string> = new Set();

function resolveEffectiveCollapsedDiffFileKeys(
  diffFileKeys: readonly string[],
  defaultCollapsed: ReadonlySet<string>,
  overrides: ReadonlyMap<string, boolean>,
): ReadonlySet<string> {
  if (overrides.size === 0) return defaultCollapsed;
  const effective = new Set<string>();
  for (const fileKey of diffFileKeys) {
    const override = overrides.get(fileKey);
    if (override === true || (override === undefined && defaultCollapsed.has(fileKey))) {
      effective.add(fileKey);
    }
  }
  return effective;
}

/** Collapse control for one file header; re-renders only when its own file changes. */
function DiffFileCollapseToggle({
  filePath,
  fileKey,
  collapsed,
  unavailable,
  iconClassName,
  onToggle,
}: {
  filePath: string;
  fileKey: string;
  collapsed: boolean;
  unavailable: boolean;
  iconClassName: string;
  onToggle: (fileKey: string) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost"
            className="-ms-0.5"
            aria-label={collapsed ? `Expand ${filePath}` : `Collapse ${filePath}`}
            aria-expanded={!collapsed}
            disabled={unavailable}
            onClick={(event) => {
              event.stopPropagation();
              onToggle(fileKey);
            }}
          />
        }
      >
        <MorphIcon
          className={cn("size-4", iconClassName)}
          icon={collapsed ? ChevronRight : ChevronDown}
        />
      </TooltipTrigger>
      <TooltipPopup side="top">{collapsed ? "Expand diff" : "Collapse diff"}</TooltipPopup>
    </Tooltip>
  );
}

/** Copy path, copy patch, editor, viewed toggle, auto-collapse, and status controls for one file header. */
function DiffFileHeaderSuffix({
  fileDiff,
  filePath,
  fileKey,
  collapsed,
  viewed,
  autoCollapseReason,
  changedLines,
  hasStat,
  error,
  truncated,
  onExpand,
  onToggleViewed,
  onOpenInEditor,
  onRetry,
}: {
  fileDiff: FileDiffMetadata;
  filePath: string;
  fileKey: string;
  collapsed: boolean;
  viewed: boolean;
  autoCollapseReason: DiffAutoCollapseReason | null;
  changedLines: number;
  hasStat: boolean;
  error: boolean;
  truncated: boolean;
  onExpand: (fileKey: string) => void;
  onToggleViewed: (fileKey: string) => void;
  onOpenInEditor: (path: string) => void;
  onRetry: (path: string) => void;
}) {
  const [patchCopied, setPatchCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );
  const handleCopyPatch = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      const patch = formatFileDiffAsUnifiedPatch(fileDiff);
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
      void navigator.clipboard.writeText(patch).then(
        () => {
          if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
          setPatchCopied(true);
          copiedTimerRef.current = setTimeout(() => {
            setPatchCopied(false);
            copiedTimerRef.current = null;
          }, 1200);
        },
        () => undefined,
      );
    },
    [fileDiff],
  );

  return (
    <>
      <DiffFilePathCopyButton filePath={filePath} />
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              aria-label={`Copy patch for ${filePath}`}
              onClick={handleCopyPatch}
            />
          }
        >
          {patchCopied ? (
            <CheckIcon className="size-3 text-success" />
          ) : (
            <ClipboardCopyIcon className="size-3" />
          )}
        </TooltipTrigger>
        <TooltipPopup side="top">{patchCopied ? "Copied patch" : "Copy patch"}</TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="icon-micro"
              variant="ghost"
              aria-label={`Open ${filePath} in editor`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenInEditor(filePath);
              }}
            />
          }
        >
          <ExternalLinkIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup side="top">Open in editor</TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="micro"
              variant={viewed ? "secondary" : "ghost"}
              aria-pressed={viewed}
              aria-label={viewed ? `Mark ${filePath} as unviewed` : `Mark ${filePath} as viewed`}
              onClick={(event) => {
                event.stopPropagation();
                onToggleViewed(fileKey);
              }}
            />
          }
        >
          {viewed ? (
            <CheckCircle2Icon className="size-3 text-success" />
          ) : (
            <CircleIcon className="size-3" />
          )}
          <span>Viewed</span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {viewed ? "Marked as viewed" : "Mark file as viewed"}
        </TooltipPopup>
      </Tooltip>
      {collapsed && viewed ? (
        <Button
          type="button"
          size="micro"
          variant="outline"
          aria-label={`Expand viewed diff for ${filePath}`}
          onClick={(event) => {
            event.stopPropagation();
            onExpand(fileKey);
          }}
        >
          Expand
        </Button>
      ) : collapsed && !viewed && autoCollapseReason !== null ? (
        <Button
          type="button"
          size="micro"
          variant="outline"
          aria-label={`Expand auto-collapsed diff for ${filePath}`}
          onClick={(event) => {
            event.stopPropagation();
            onExpand(fileKey);
          }}
        >
          {formatDiffAutoCollapseBadge(autoCollapseReason, changedLines)}
        </Button>
      ) : null}
      {hasStat ? (
        <DiffFileStatus error={error} truncated={truncated} retry={() => onRetry(filePath)} />
      ) : null}
    </>
  );
}

interface DiffPanelProps {
  mode?: DiffPanelMode;
  composerDraftTarget: ScopedThreadRef | DraftId;
  workspaceMutationId: string | null;
}

export default function DiffPanel({
  mode = "inline",
  composerDraftTarget,
  workspaceMutationId,
}: DiffPanelProps) {
  const { resolvedTheme } = useTheme();
  const diffLayout = useClientSettings(selectDiffLayout);
  const wordWrap = useClientSettings(selectWordWrap);
  const diffIgnoreWhitespace = useClientSettings(selectDiffIgnoreWhitespace);
  const diffFilesCollapsedSetting = useClientSettings(selectDiffFilesCollapsed);
  const timestampFormat = useClientSettings(selectTimestampFormat);
  const updateClientSettings = useUpdateClientSettings();
  const [fileTreeOpen, setFileTreeOpen] = useLocalStorage(
    DIFF_FILE_TREE_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const [baseRefQuery, setBaseRefQuery] = useState("");
  const [collapsedDiffFiles, setCollapsedDiffFiles] = useState<CollapsedDiffFilesState>(() => ({
    scopeKey: null,
    overrides: EMPTY_COLLAPSED_OVERRIDES,
  }));
  const [viewedDiffFiles, setViewedDiffFiles] = useState<ViewedDiffFilesState>(() => ({
    scopeKey: null,
    fileKeys: EMPTY_VIEWED_DIFF_FILE_KEYS,
  }));
  const [checkpointRetryNonce, setCheckpointRetryNonce] = useState(0);
  const [activeNavigatedFileKey, setActiveNavigatedFileKey] = useState<string | null>(null);
  const [activeNavigatedHunkKey, setActiveNavigatedHunkKey] = useState<string | null>(null);
  const navChordRef = useRef<{ key: "[" | "]"; at: number } | null>(null);
  const [codeView, setCodeView] = useState<AnnotatableCodeViewHandle | null>(null);

  const routeThreadRef = useParams({
    strict: false,
    select: (params) => resolveThreadRouteRef(params),
  });
  const activeThreadId = routeThreadRef?.threadId ?? null;
  const activeThread = useThreadShell(routeThreadRef);
  const activeThreadProjection = useThreadProjection(routeThreadRef)?.projection ?? null;
  const fileAccess = useFilesystemReadAccess(activeThread?.environmentId ?? null);
  const { canReadFiles } = fileAccess;
  const activeProjectId = activeThread?.projectId ?? null;
  const activeProject = useProject(
    activeThread && activeProjectId
      ? {
          environmentId: activeThread.environmentId,
          projectId: activeProjectId,
        }
      : null,
  );
  const activeCwd = activeThread?.worktreePath ?? activeProject?.workspaceRoot;
  const activeRepositoryRoot = activeThread?.worktreePath
    ? undefined
    : activeProject?.repositoryIdentity?.rootPath;
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(activeThread?.environmentId ?? null),
  );
  const onFileContextMenu = useFileContextMenuHandler(activeThread?.environmentId ?? null);
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeThread?.environmentId ?? null,
    serverConfig?.availableEditors ?? [],
  );
  const getDiffFileContents = useAtomCommand(reviewEnvironment.diffFileContents);
  const gitStatusQuery = useEnvironmentQuery(
    activeThread !== null && activeThread !== undefined && activeCwd != null
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: activeCwd },
        })
      : null,
  );
  const diffSelection = useDiffPanelStore((state) =>
    selectThreadDiffPanelSelection(state.byThreadKey, routeThreadRef),
  );
  const isGitRepo = gitStatusQuery.data?.isRepo ?? true;
  const { turnDiffSummaries, inferredCheckpointTurnCountByRunId } =
    useTurnDiffSummaries(activeThreadProjection);
  const orderedTurnDiffSummaries = useMemo(
    () =>
      [...turnDiffSummaries].toSorted((left, right) => {
        const leftTurnCount =
          left.checkpointTurnCount ?? inferredCheckpointTurnCountByRunId[left.runId] ?? 0;
        const rightTurnCount =
          right.checkpointTurnCount ?? inferredCheckpointTurnCountByRunId[right.runId] ?? 0;
        if (leftTurnCount !== rightTurnCount) {
          return rightTurnCount - leftTurnCount;
        }
        return right.completedAt.localeCompare(left.completedAt);
      }),
    [inferredCheckpointTurnCountByRunId, turnDiffSummaries],
  );

  useEffect(() => {
    if (!routeThreadRef || diffSelection.kind !== "turn") return;
    useDiffPanelStore.getState().reconcileTurnSelection(
      routeThreadRef,
      orderedTurnDiffSummaries.map((summary) => summary.runId),
    );
  }, [diffSelection, orderedTurnDiffSummaries, routeThreadRef]);

  const selectedRunId = diffSelection.kind === "turn" ? diffSelection.turnId : null;
  const selectedGitScope = diffSelection.kind === "unstaged" ? "unstaged" : "branch";
  const selectedBaseRef = diffSelection.kind === "branch" ? diffSelection.baseRef : null;
  const selectedFilePath = diffSelection.kind === "turn" ? diffSelection.filePath : null;
  const selectedFileRevealRequestId =
    diffSelection.kind === "turn" ? diffSelection.revealRequestId : 0;
  const selectedTurn =
    selectedRunId === null
      ? undefined
      : (orderedTurnDiffSummaries.find((summary) => summary.runId === selectedRunId) ??
        orderedTurnDiffSummaries[0]);
  const selectedCheckpointTurnCount =
    selectedTurn &&
    (selectedTurn.checkpointTurnCount ?? inferredCheckpointTurnCountByRunId[selectedTurn.runId]);
  const latestTurn = orderedTurnDiffSummaries[0];
  const selectedScopeLabel =
    selectedRunId === null
      ? selectedGitScope === "unstaged"
        ? "Uncommitted"
        : "Changes"
      : selectedTurn?.runId === latestTurn?.runId
        ? "Latest turn"
        : `Turn ${selectedCheckpointTurnCount ?? "?"}`;
  const reviewSectionId = selectedTurn ? `turn:${selectedTurn.runId}` : selectedGitScope;
  const collapseScopeKey = routeThreadRef
    ? `${routeThreadRef.environmentId}:${routeThreadRef.threadId}:${reviewSectionId}`
    : null;
  const codeViewMountKey = collapseScopeKey ?? reviewSectionId;
  const reviewSectionTitle = selectedTurn
    ? `Turn ${selectedCheckpointTurnCount ?? "?"}`
    : selectedGitScope === "unstaged"
      ? "Uncommitted"
      : "Changes";
  const selectedCheckpointRange = useMemo(
    () =>
      typeof selectedCheckpointTurnCount === "number"
        ? {
            fromTurnCount: Math.max(0, selectedCheckpointTurnCount - 1),
            toTurnCount: selectedCheckpointTurnCount,
          }
        : null,
    [selectedCheckpointTurnCount],
  );
  const activeCheckpointDiff = useCheckpointDiff(
    {
      environmentId: activeThread?.environmentId ?? null,
      threadId: activeThreadId,
      fromTurnCount: selectedCheckpointRange?.fromTurnCount ?? null,
      toTurnCount: selectedCheckpointRange?.toTurnCount ?? null,
      ignoreWhitespace: diffIgnoreWhitespace,
      cacheScope: selectedTurn
        ? `turn:${selectedTurn.runId}${checkpointRetryNonce > 0 ? `:retry:${checkpointRetryNonce}` : ""}`
        : null,
    },
    { enabled: isGitRepo && selectedTurn !== undefined },
  );
  const branchDiffPreview = useEnvironmentQuery(
    canReadFiles && selectedRunId === null && activeThread && activeCwd
      ? reviewEnvironment.diffPreview({
          environmentId: activeThread.environmentId,
          input: {
            cwd: activeCwd,
            ...(selectedBaseRef ? { baseRef: selectedBaseRef } : {}),
            ignoreWhitespace: diffIgnoreWhitespace,
          },
        })
      : null,
  );
  const canRefreshGitDiff =
    isGitRepo && selectedRunId === null && activeThread != null && activeCwd != null;
  const activeThreadRefreshKey = routeThreadRef
    ? `${routeThreadRef.environmentId}:${routeThreadRef.threadId}`
    : null;

  const selectedGitSource = branchDiffPreview.data?.sources.find(
    (source) => source.kind === (selectedGitScope === "unstaged" ? "working-tree" : "branch-range"),
  );
  const refreshPreviewQuery = branchDiffPreview.refresh;
  const refreshDiffFromUserAction = refreshPreviewQuery;

  const currentLoadDiffFiles = useMemo<FileDiffContentsLoader | undefined>(() => {
    const preview = branchDiffPreview.data;
    if (selectedRunId !== null || !activeThread || !preview || !selectedGitSource) {
      return undefined;
    }

    if (!canReadFiles) return undefined;
    return createGitDiffFileContentsLoader(getDiffFileContents, {
      environmentId: activeThread.environmentId,
      cwd: preview.cwd,
      sourceKind: selectedGitSource.kind,
      baseRef: selectedGitSource.baseRef,
      headRef: selectedGitSource.headRef,
      cacheKey: selectedGitSource.diffHash,
    });
  }, [
    activeThread,
    branchDiffPreview.data,
    getDiffFileContents,
    canReadFiles,
    selectedGitSource,
    selectedRunId,
  ]);
  const loadDiffFilesRef = useRef(currentLoadDiffFiles);
  loadDiffFilesRef.current = currentLoadDiffFiles;
  const loadDiffFiles = useCallback<FileDiffContentsLoader>(async (fileDiff) => {
    const loader = loadDiffFilesRef.current;
    if (!loader) throw new Error("Diff file contents are unavailable for this selection.");
    return loader(fileDiff);
  }, []);
  const localBranchRefs = useEnvironmentQuery(
    selectedRunId === null &&
      selectedGitScope === "branch" &&
      activeThread &&
      branchDiffPreview.data?.cwd
      ? vcsEnvironment.listRefs({
          environmentId: activeThread.environmentId,
          input: {
            cwd: branchDiffPreview.data.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "local",
            ...(baseRefQuery.trim().length > 0 ? { query: baseRefQuery.trim() } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const remoteBranchRefs = useEnvironmentQuery(
    selectedRunId === null &&
      selectedGitScope === "branch" &&
      activeThread &&
      branchDiffPreview.data?.cwd
      ? vcsEnvironment.listRefs({
          environmentId: activeThread.environmentId,
          input: {
            cwd: branchDiffPreview.data.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "remote",
            ...(baseRefQuery.trim().length > 0 ? { query: baseRefQuery.trim() } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const baseRefChoices = buildBaseRefChoices(
    localBranchRefs.data?.refs.filter((ref) => ref.name !== selectedGitSource?.headRef) ?? [],
    remoteBranchRefs.data?.refs ?? [],
  );
  const matchingBaseRefChoices = filterBaseRefChoices(baseRefChoices, baseRefQuery);
  const valueForBaseRefChoice = (choice: (typeof baseRefChoices)[number]) =>
    selectedBaseRef && selectedBaseRef === choice.remote?.name
      ? selectedBaseRef
      : (choice.local?.name ?? choice.remote?.name ?? choice.id);
  const baseRefItems = [AUTOMATIC_BASE_REF, ...baseRefChoices.map(valueForBaseRefChoice)];
  const filteredBaseRefItems = [
    ...(baseRefQuery.trim().length === 0 ? [AUTOMATIC_BASE_REF] : []),
    ...matchingBaseRefChoices.map(valueForBaseRefChoice),
  ];
  const gitDiff = selectedGitSource?.diff;

  const selectedPatch = selectedTurn ? activeCheckpointDiff.data?.diff : gitDiff;
  const isSelectedPatchTruncated = !selectedTurn && selectedGitSource?.truncated === true;
  const isLoadingSelectedPatch = selectedTurn
    ? activeCheckpointDiff.isPending
    : branchDiffPreview.isPending;
  const selectedPatchError = selectedTurn ? activeCheckpointDiff.error : branchDiffPreview.error;
  const hasResolvedPatch = typeof selectedPatch === "string";
  const hasNoNetChanges = hasResolvedPatch && selectedPatch.trim().length === 0;
  const lazySource =
    !selectedTurn && selectedGitSource?.truncated && selectedGitSource.files
      ? selectedGitSource
      : null;
  const renderablePatch = useMemo(
    () =>
      lazySource
        ? null
        : getRenderablePatch(selectedPatch, `diff-panel:${resolvedTheme}`, {
            compactPartialHunkOffsets: selectedRunId === null,
          }),
    [lazySource, resolvedTheme, selectedPatch, selectedRunId],
  );
  const fileStats = useMemo(
    () => new Map(lazySource?.files?.map((file) => [file.path, file])),
    [lazySource?.files],
  );
  const {
    scope: filePatchScope,
    isPending: areFilePatchesPending,
    fileStates,
    retry,
    requestFile,
    readyFilePaths,
    renderableFiles,
    settledFileCount,
    loadNextFiles,
  } = useReviewFilePatches({
    environmentId: activeThread?.environmentId,
    cwd: branchDiffPreview.data?.cwd,
    source: lazySource,
    baseRef: lazySource?.baseRef ?? selectedBaseRef,
    ignoreWhitespace: diffIgnoreWhitespace,
    theme: resolvedTheme,
    revision: branchDiffPreview.data
      ? DateTime.formatIso(branchDiffPreview.data.generatedAt)
      : undefined,
    preview: renderablePatch,
  });
  const refreshBranchDiffPreview = refreshPreviewQuery;

  useEffect(() => {
    if (!canRefreshGitDiff) return;
    const refreshOnFocus = () => refreshBranchDiffPreview();
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [canRefreshGitDiff, refreshBranchDiffPreview]);

  useWorkspaceMutationRefresh({
    enabled: canRefreshGitDiff,
    mutationId: workspaceMutationId,
    refresh: refreshBranchDiffPreview,
    resourceKey: `diff:${activeThreadRefreshKey ?? ""}`,
  });

  const isRefreshingDiff = branchDiffPreview.isPending || areFilePatchesPending;
  const renderableFileEntries = useMemo(
    () => renderableFiles.map(getCachedFileEntry),
    [renderableFiles],
  );
  const autoCollapseByFileKey = useMemo(() => {
    const map = new Map<
      string,
      { readonly reason: DiffAutoCollapseReason; readonly changedLines: number }
    >();
    for (const { fileDiff, fileKey } of renderableFileEntries) {
      const filePath = resolveFileDiffPath(fileDiff);
      const stat = fileStats.get(filePath) ?? getDiffLineStat([fileDiff]);
      const changedLines = stat.additions + stat.deletions;
      const reason = getDiffAutoCollapseReason({ filePath, changedLines });
      if (reason !== null) {
        map.set(fileKey, { reason, changedLines });
      }
    }
    return map;
  }, [fileStats, renderableFileEntries]);
  const diffFileKeys = useMemo(
    () => renderableFileEntries.map((file) => file.fileKey),
    [renderableFileEntries],
  );
  const defaultCollapsedDiffFileKeys = useMemo(() => {
    if (diffFilesCollapsedSetting) {
      return new Set(diffFileKeys);
    }
    if (autoCollapseByFileKey.size === 0) {
      return EMPTY_COLLAPSED_DIFF_FILE_KEYS;
    }
    return new Set(autoCollapseByFileKey.keys());
  }, [autoCollapseByFileKey, diffFileKeys, diffFilesCollapsedSetting]);
  const activeCollapseOverrides =
    collapsedDiffFiles.scopeKey === collapseScopeKey
      ? collapsedDiffFiles.overrides
      : EMPTY_COLLAPSED_OVERRIDES;
  const collapsedDiffFileKeys = useMemo(
    () =>
      resolveEffectiveCollapsedDiffFileKeys(
        diffFileKeys,
        defaultCollapsedDiffFileKeys,
        activeCollapseOverrides,
      ),
    [activeCollapseOverrides, defaultCollapsedDiffFileKeys, diffFileKeys],
  );
  const viewedDiffFileKeys =
    viewedDiffFiles.scopeKey === collapseScopeKey
      ? viewedDiffFiles.fileKeys
      : EMPTY_VIEWED_DIFF_FILE_KEYS;
  const viewedFileCount = useMemo(() => {
    if (viewedDiffFileKeys.size === 0 || diffFileKeys.length === 0) return 0;
    let count = 0;
    for (const key of diffFileKeys) {
      if (viewedDiffFileKeys.has(key)) count += 1;
    }
    return count;
  }, [diffFileKeys, viewedDiffFileKeys]);
  const diffHunkTargets = useMemo<readonly DiffHunkTarget[]>(() => {
    const targets: DiffHunkTarget[] = [];
    renderableFileEntries.forEach(({ fileDiff, fileKey }, fileIndex) => {
      const filePath = resolveFileDiffPath(fileDiff);
      fileDiff.hunks.forEach((hunk, hunkIndex) => {
        const useAdditions = hunk.additionCount > 0;
        const lineNumber = Math.max(1, useAdditions ? hunk.additionStart : hunk.deletionStart);
        targets.push({
          hunkKey: `${fileKey}#${hunkIndex}`,
          fileKey,
          filePath,
          fileIndex,
          lineNumber,
          side: useAdditions ? "additions" : "deletions",
        });
      });
    });
    return targets;
  }, [renderableFileEntries]);
  const renderLoadingBoundary = useCallback(
    () =>
      settledFileCount < renderableFiles.length ? (
        <DiffFileLoadingBoundary
          load={loadNextFiles}
          count={renderableFiles.length - settledFileCount}
        />
      ) : null,
    [settledFileCount, renderableFiles.length, loadNextFiles],
  );
  const codeViewFiles = useMemo(
    () =>
      renderableFileEntries
        .filter(({ fileDiff }) => !lazySource || readyFilePaths.has(resolveFileDiffPath(fileDiff)))
        .map(({ fileDiff, fileKey, fileVersion }) => {
          return {
            fileDiff,
            filePath: resolveFileDiffPath(fileDiff),
            fileKey,
            fileVersion,
            // Header-only placeholders use the viewer's collapsed geometry until their patch arrives.
            collapsed:
              collapsedDiffFileKeys.has(fileKey) ||
              fileDiff.cacheKey?.endsWith(":pending") === true,
          };
        }),
    [collapsedDiffFileKeys, renderableFileEntries, lazySource, readyFilePaths],
  );
  const allDiffFilesCollapsed = areAllDiffFilesCollapsed(diffFileKeys, collapsedDiffFileKeys);
  const diffLineStat = useMemo(() => {
    if (!selectedTurn && selectedGitSource?.files) {
      return selectedGitSource.files.reduce(
        (total, file) => ({
          additions: total.additions + file.additions,
          deletions: total.deletions + file.deletions,
        }),
        { additions: 0, deletions: 0 },
      );
    }
    return getDiffLineStat(renderableFiles);
  }, [renderableFiles, selectedGitSource, selectedTurn]);
  const fileTreeEntries = useMemo(() => diffFileTreeEntries(renderableFiles), [renderableFiles]);
  const selectedDiffFileKey = selectedFilePath
    ? (codeViewFiles.find((candidate) => candidate.filePath === selectedFilePath)?.fileKey ?? null)
    : null;

  useEffect(() => {
    if (!selectedDiffFileKey || !codeView?.getInstance()) return;
    codeView.scrollTo({ type: "item", id: selectedDiffFileKey, align: "start" });
  }, [codeView, codeViewMountKey, selectedDiffFileKey, selectedFileRevealRequestId]);

  const treeRevealScope = useMemo(
    () => ({ collapseScopeKey, diffSelection }),
    [collapseScopeKey, diffSelection],
  );
  const requestTreeReveal = useCodeViewFileReveal(
    codeView,
    treeRevealScope,
    codeViewFiles.map((file) => file.fileKey),
  );
  const revealDiffFile = useCallback(
    (filePath: string) => {
      const index = renderableFileEntries.findIndex(
        (candidate) => resolveFileDiffPath(candidate.fileDiff) === filePath,
      );
      const file = renderableFileEntries[index];
      if (!file) return;
      setCollapsedDiffFiles((current) => {
        const next = new Map(
          current.scopeKey === collapseScopeKey ? current.overrides : EMPTY_COLLAPSED_OVERRIDES,
        );
        next.set(file.fileKey, false);
        return { scopeKey: collapseScopeKey, overrides: next };
      });
      setActiveNavigatedFileKey(file.fileKey);
      if (lazySource && index >= settledFileCount) {
        requestFile(index);
      }
      requestTreeReveal(file.fileKey);
    },
    [
      renderableFileEntries,
      collapseScopeKey,
      requestTreeReveal,
      lazySource,
      settledFileCount,
      requestFile,
    ],
  );

  const externalRevealRef = useRef<{ cache: string; key: string } | null>(null);
  useEffect(() => {
    if (!lazySource || !selectedFilePath) return;
    const key = `${selectedFilePath}:${selectedFileRevealRequestId}`;
    if (
      externalRevealRef.current?.cache === filePatchScope &&
      externalRevealRef.current.key === key
    )
      return;
    externalRevealRef.current = { cache: filePatchScope, key };
    revealDiffFile(selectedFilePath);
  }, [lazySource, selectedFilePath, selectedFileRevealRequestId, filePatchScope, revealDiffFile]);

  const openDiffFile = useCallback(
    (filePath: string) => {
      openDiffFilePrimaryAction({
        threadRef: routeThreadRef,
        filePath,
        activeCwd,
        repositoryRoot: activeRepositoryRoot,
        openInEditor: (targetPath) => {
          void (async () => {
            const result = await openInPreferredEditor(targetPath);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              console.warn("Failed to open diff file in editor.", {
                operation: "open-diff-file",
                ...(routeThreadRef
                  ? {
                      environmentId: routeThreadRef.environmentId,
                      threadId: routeThreadRef.threadId,
                    }
                  : {}),
                ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
              });
            }
          })();
        },
      });
    },
    [activeCwd, activeRepositoryRoot, openInPreferredEditor, routeThreadRef],
  );
  const collapseDefaultsRef = useRef({
    collapseScopeKey,
    defaultCollapsedDiffFileKeys,
    viewedDiffFileKeys,
  });
  useLayoutEffect(() => {
    collapseDefaultsRef.current = {
      collapseScopeKey,
      defaultCollapsedDiffFileKeys,
      viewedDiffFileKeys,
    };
  }, [collapseScopeKey, defaultCollapsedDiffFileKeys, viewedDiffFileKeys]);
  const toggleDiffFileCollapsed = useCallback((fileKey: string) => {
    const { collapseScopeKey, defaultCollapsedDiffFileKeys } = collapseDefaultsRef.current;
    setCollapsedDiffFiles((current) => {
      const baseOverrides =
        current.scopeKey === collapseScopeKey ? current.overrides : EMPTY_COLLAPSED_OVERRIDES;
      const isCurrentlyCollapsed =
        baseOverrides.get(fileKey) ?? defaultCollapsedDiffFileKeys.has(fileKey);
      const next = new Map(baseOverrides);
      next.set(fileKey, !isCurrentlyCollapsed);
      return { scopeKey: collapseScopeKey, overrides: next };
    });
  }, []);
  // Find can ask again before the unfolded file reaches the viewer, so this must never fold.
  const unfoldDiffFile = useCallback((fileKey: string) => {
    const { collapseScopeKey, defaultCollapsedDiffFileKeys } = collapseDefaultsRef.current;
    setCollapsedDiffFiles((current) => {
      const baseOverrides =
        current.scopeKey === collapseScopeKey ? current.overrides : EMPTY_COLLAPSED_OVERRIDES;
      const isCurrentlyCollapsed =
        baseOverrides.get(fileKey) ?? defaultCollapsedDiffFileKeys.has(fileKey);
      if (!isCurrentlyCollapsed) return current;
      const next = new Map(baseOverrides);
      next.set(fileKey, false);
      return { scopeKey: collapseScopeKey, overrides: next };
    });
  }, []);
  const toggleDiffFileViewed = useCallback((fileKey: string) => {
    const { collapseScopeKey, viewedDiffFileKeys } = collapseDefaultsRef.current;
    const markingViewed = !viewedDiffFileKeys.has(fileKey);
    setViewedDiffFiles((current) => {
      const next = new Set(
        current.scopeKey === collapseScopeKey ? current.fileKeys : EMPTY_VIEWED_DIFF_FILE_KEYS,
      );
      if (markingViewed) {
        next.add(fileKey);
      } else {
        next.delete(fileKey);
      }
      return { scopeKey: collapseScopeKey, fileKeys: next };
    });
    // Marking a file as viewed collapses it automatically; unmarking expands it.
    setCollapsedDiffFiles((collapseCurrent) => {
      const nextOverrides = new Map(
        collapseCurrent.scopeKey === collapseScopeKey
          ? collapseCurrent.overrides
          : EMPTY_COLLAPSED_OVERRIDES,
      );
      nextOverrides.set(fileKey, markingViewed);
      return { scopeKey: collapseScopeKey, overrides: nextOverrides };
    });
  }, []);

  const navigateDiffFile = useCallback(
    (direction: 1 | -1) => {
      if (renderableFileEntries.length === 0) return;
      const currentKey = activeNavigatedFileKey ?? selectedDiffFileKey;
      const currentIndex = currentKey
        ? renderableFileEntries.findIndex((entry) => entry.fileKey === currentKey)
        : -1;
      const nextIndex =
        currentIndex === -1
          ? direction > 0
            ? 0
            : renderableFileEntries.length - 1
          : (currentIndex + direction + renderableFileEntries.length) %
            renderableFileEntries.length;
      const target = renderableFileEntries[nextIndex];
      if (!target) return;
      setActiveNavigatedHunkKey(null);
      revealDiffFile(resolveFileDiffPath(target.fileDiff));
    },
    [activeNavigatedFileKey, renderableFileEntries, revealDiffFile, selectedDiffFileKey],
  );

  const navigateDiffHunk = useCallback(
    (direction: 1 | -1) => {
      if (diffHunkTargets.length === 0) return;
      const currentIndex = activeNavigatedHunkKey
        ? diffHunkTargets.findIndex((target) => target.hunkKey === activeNavigatedHunkKey)
        : -1;
      const nextIndex =
        currentIndex === -1
          ? direction > 0
            ? 0
            : diffHunkTargets.length - 1
          : (currentIndex + direction + diffHunkTargets.length) % diffHunkTargets.length;
      const target = diffHunkTargets[nextIndex];
      if (!target) return;
      setActiveNavigatedHunkKey(target.hunkKey);
      setActiveNavigatedFileKey(target.fileKey);
      unfoldDiffFile(target.fileKey);
      if (lazySource && target.fileIndex >= settledFileCount) {
        requestFile(target.fileIndex);
      }
      if (codeView?.getInstance()) {
        codeView.scrollTo({
          type: "line",
          id: target.fileKey,
          lineNumber: target.lineNumber,
          side: target.side,
          align: "start",
        });
      } else {
        requestTreeReveal(target.fileKey);
      }
    },
    [
      activeNavigatedHunkKey,
      codeView,
      diffHunkTargets,
      lazySource,
      requestFile,
      requestTreeReveal,
      settledFileCount,
      unfoldDiffFile,
    ],
  );

  const handleDiffPanelKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableFocused(event.target)) return;
      if (event.key === "]" || event.key === "[") {
        navChordRef.current = { key: event.key, at: Date.now() };
        return;
      }
      const pendingChord = navChordRef.current;
      const keyLower = event.key.toLowerCase();
      if (
        pendingChord !== null &&
        Date.now() - pendingChord.at <= DIFF_NAVIGATION_CHORD_TIMEOUT_MS
      ) {
        if (keyLower === "f") {
          navChordRef.current = null;
          event.preventDefault();
          navigateDiffFile(pendingChord.key === "]" ? 1 : -1);
          return;
        }
        if (keyLower === "c") {
          navChordRef.current = null;
          event.preventDefault();
          navigateDiffHunk(pendingChord.key === "]" ? 1 : -1);
          return;
        }
      }
      navChordRef.current = null;
    },
    [navigateDiffFile, navigateDiffHunk],
  );

  const toggleDiffFileCollapse = useCallback(() => {
    setCollapsedDiffFiles((current) => {
      const baseOverrides =
        current.scopeKey === collapseScopeKey ? current.overrides : EMPTY_COLLAPSED_OVERRIDES;
      const effectiveKeys = resolveEffectiveCollapsedDiffFileKeys(
        diffFileKeys,
        defaultCollapsedDiffFileKeys,
        baseOverrides,
      );
      const nextCollapsedKeys = toggleAllDiffFiles(diffFileKeys, effectiveKeys);
      const nextOverrides = new Map<string, boolean>();
      for (const key of diffFileKeys) {
        nextOverrides.set(key, nextCollapsedKeys.has(key));
      }
      return {
        scopeKey: collapseScopeKey,
        overrides: nextOverrides,
      };
    });
  }, [collapseScopeKey, defaultCollapsedDiffFileKeys, diffFileKeys]);

  useEffect(() => {
    const onToggleCollapseAll = () => {
      toggleDiffFileCollapse();
    };
    window.addEventListener(DIFF_TOGGLE_COLLAPSE_ALL_EVENT, onToggleCollapseAll);
    return () => window.removeEventListener(DIFF_TOGGLE_COLLAPSE_ALL_EVENT, onToggleCollapseAll);
  }, [toggleDiffFileCollapse]);

  const annotatableCodeViewOptions = useMemo(
    () => ({
      diffStyle: (diffLayout === "split" ? "split" : "unified") as "split" | "unified",
      lineDiffType: "word" as const,
      overflow: (wordWrap ? "wrap" : "scroll") as "wrap" | "scroll",
      theme: resolveDiffThemeName(resolvedTheme),
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
      themeType: resolvedTheme as DiffThemeType,
      stickyHeaders: true,
      ...(currentLoadDiffFiles ? { loadDiffFiles } : {}),
    }),
    [currentLoadDiffFiles, diffLayout, loadDiffFiles, resolvedTheme, wordWrap],
  );

  const activeNavigatedFileIndex = useMemo(() => {
    const activeKey = activeNavigatedFileKey ?? selectedDiffFileKey;
    if (!activeKey) return -1;
    return renderableFileEntries.findIndex((entry) => entry.fileKey === activeKey);
  }, [activeNavigatedFileKey, renderableFileEntries, selectedDiffFileKey]);

  const syncedTreeSelectedPath = useMemo(() => {
    if (activeNavigatedFileIndex >= 0) {
      const entry = renderableFileEntries[activeNavigatedFileIndex];
      if (entry) return resolveFileDiffPath(entry.fileDiff);
    }
    return selectedFilePath;
  }, [activeNavigatedFileIndex, renderableFileEntries, selectedFilePath]);

  const renderHeaderFilenameSuffix = useCallback(
    (fileDiff: FileDiffMetadata) => {
      const path = resolveFileDiffPath(fileDiff);
      const fileKey = getCachedFileEntry(fileDiff).fileKey;
      const state = fileStates.get(path);
      const autoCollapse = autoCollapseByFileKey.get(fileKey);
      return (
        <DiffFileHeaderSuffix
          fileDiff={fileDiff}
          filePath={path}
          fileKey={fileKey}
          collapsed={collapsedDiffFileKeys.has(fileKey)}
          viewed={viewedDiffFileKeys.has(fileKey)}
          autoCollapseReason={autoCollapse?.reason ?? null}
          changedLines={autoCollapse?.changedLines ?? 0}
          hasStat={fileStats.has(path)}
          error={state?.error ?? false}
          truncated={state?.truncated ?? false}
          onExpand={unfoldDiffFile}
          onToggleViewed={toggleDiffFileViewed}
          onOpenInEditor={openDiffFile}
          onRetry={retry}
        />
      );
    },
    [
      autoCollapseByFileKey,
      collapsedDiffFileKeys,
      fileStates,
      fileStats,
      openDiffFile,
      retry,
      toggleDiffFileViewed,
      unfoldDiffFile,
      viewedDiffFileKeys,
    ],
  );

  const renderHeaderPrefix = useCallback(
    (fileDiff: FileDiffMetadata, fileKey: string) => {
      const unavailable = fileDiff.cacheKey?.endsWith(":pending") === true;
      return (
        <DiffFileCollapseToggle
          filePath={resolveFileDiffPath(fileDiff)}
          fileKey={fileKey}
          collapsed={unavailable || collapsedDiffFileKeys.has(fileKey)}
          unavailable={unavailable}
          iconClassName={getDiffCollapseIconClassName(fileDiff)}
          onToggle={toggleDiffFileCollapsed}
        />
      );
    },
    [collapsedDiffFileKeys, toggleDiffFileCollapsed],
  );

  const renderLazyHeaderMetadata = useCallback(
    (fileDiff: FileDiffMetadata) => {
      const stat = fileStats.get(resolveFileDiffPath(fileDiff));
      return stat ? <DiffStatLabel additions={stat.additions} deletions={stat.deletions} /> : null;
    },
    [fileStats],
  );

  const retrySelectedPatch = useCallback(() => {
    if (selectedTurn) {
      setCheckpointRetryNonce((value) => value + 1);
    } else {
      refreshDiffFromUserAction();
    }
  }, [refreshDiffFromUserAction, selectedTurn]);

  const selectTurn = (runId: RunId) => {
    if (!routeThreadRef) return;
    useDiffPanelStore.getState().selectTurn(routeThreadRef, runId);
  };
  const selectGitScope = (scope: "branch" | "unstaged") => {
    if (!routeThreadRef) return;
    useDiffPanelStore.getState().selectGitScope(routeThreadRef, scope);
  };
  const selectBranchBaseRef = (baseRef: string | null) => {
    if (!routeThreadRef) return;
    useDiffPanelStore.getState().selectBranchBaseRef(routeThreadRef, baseRef);
  };
  // The scope menu has two radio groups: the top-level one treats the latest
  // turn as "latest", while the turn sub-menu keys every turn by id so the
  // latest turn is also marked there.
  const selectedTurnValue = selectedTurn ? `turn:${selectedTurn.runId}` : "";
  const selectedScopeValue =
    selectedRunId === null
      ? selectedGitScope
      : selectedTurn?.runId === latestTurn?.runId
        ? "latest"
        : selectedTurnValue;
  const selectScopeValue = (value: string) => {
    if (value === "unstaged" || value === "branch") {
      selectGitScope(value);
    } else if (value === "latest") {
      if (latestTurn) selectTurn(latestTurn.runId);
    } else {
      const turn = orderedTurnDiffSummaries.find((summary) => `turn:${summary.runId}` === value);
      if (turn) selectTurn(turn.runId);
    }
  };

  const headerRow = (
    <>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="xs" variant="secondary" />}
            className="max-w-full"
            aria-label={`Diff scope: ${selectedScopeLabel}`}
          >
            <span className="truncate">{selectedScopeLabel}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={selectedScopeValue} onValueChange={selectScopeValue}>
              <DropdownMenuRadioItem value="branch" closeOnClick>
                <span>Changes</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="unstaged" closeOnClick>
                <span>Uncommitted</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="latest" closeOnClick>
                <span>Latest turn</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Turn</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={selectedTurnValue} onValueChange={selectScopeValue}>
                  {orderedTurnDiffSummaries.map((summary) => {
                    const turnCount =
                      summary.checkpointTurnCount ??
                      inferredCheckpointTurnCountByRunId[summary.runId] ??
                      "?";
                    return (
                      <DropdownMenuRadioItem
                        key={summary.runId}
                        value={`turn:${summary.runId}`}
                        closeOnClick
                      >
                        <span className="flex items-center gap-2">
                          <span>Turn {turnCount}</span>
                          <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                            {formatShortTimestamp(summary.completedAt, timestampFormat)}
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
        {selectedRunId === null && selectedGitScope === "branch" && selectedGitSource?.baseRef && (
          <div
            className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground"
            aria-label={`Comparing ${selectedGitSource.headRef ?? "HEAD"} against ${selectedGitSource.baseRef}`}
          >
            <Tooltip>
              <TooltipTrigger render={<span className="flex min-w-0 items-center gap-2" />}>
                <span className="min-w-0 max-w-48 truncate">
                  {selectedGitSource.headRef ?? "HEAD"}
                </span>
                <ArrowRightIcon className="size-3.5 shrink-0 opacity-70" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {`${selectedGitSource.headRef ?? "HEAD"} → ${selectedGitSource.baseRef}`}
              </TooltipPopup>
            </Tooltip>
            <Combobox
              items={baseRefItems}
              filteredItems={filteredBaseRefItems}
              value={selectedBaseRef ?? AUTOMATIC_BASE_REF}
              onOpenChange={(open) => {
                if (!open) setBaseRefQuery("");
              }}
              onValueChange={(value) => {
                if (!value) return;
                selectBranchBaseRef(value === AUTOMATIC_BASE_REF ? null : value);
              }}
            >
              <ComboboxTrigger
                render={<Button variant="ghost-muted" size="xs" />}
                className="min-w-0 max-w-48"
                aria-label={`Change comparison target. Currently ${selectedGitSource.baseRef}`}
              >
                <span className="min-w-0 truncate">{selectedGitSource.baseRef}</span>
                <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
              </ComboboxTrigger>
              <ComboboxPopup
                align="start"
                className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden"
              >
                <ComboboxSearchInput
                  placeholder="Search refs..."
                  value={baseRefQuery}
                  onChange={(event) => setBaseRefQuery(event.target.value)}
                />
                <div className="grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border/70 ps-3 pe-6.5 pt-2 pb-1.5 font-medium text-3xs text-muted-foreground uppercase tracking-wide">
                  <span aria-hidden="true" />
                  <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center">
                    <span>Branch</span>
                    <span className="text-right">Remote</span>
                  </div>
                </div>
                <ComboboxEmpty>No matching refs.</ComboboxEmpty>
                <ComboboxList className="max-h-64 min-w-0 overflow-x-hidden">
                  <ComboboxItem
                    className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                    value={AUTOMATIC_BASE_REF}
                  >
                    <span className="block min-w-0 truncate">Automatic</span>
                  </ComboboxItem>
                  {baseRefChoices.map((choice) => {
                    const item = valueForBaseRefChoice(choice);
                    const hasBoth = choice.local !== null && choice.remote !== null;
                    const useRemote = choice.remote?.name === item;
                    return (
                      <ComboboxItem
                        key={choice.id}
                        className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                        value={item}
                      >
                        <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center overflow-hidden">
                          <span className="block min-w-0 truncate pe-2">{choice.label}</span>
                          {hasBoth ? (
                            <div
                              className="flex justify-end"
                              onClick={(event) => event.stopPropagation()}
                              onPointerDown={(event) => event.stopPropagation()}
                            >
                              <Switch
                                aria-label={`Use remote version of ${choice.label}`}
                                checked={useRemote}
                                className="[--thumb-size:--spacing(3)]"
                                onCheckedChange={(checked) => {
                                  const nextRef = checked
                                    ? choice.remote?.name
                                    : choice.local?.name;
                                  if (nextRef) selectBranchBaseRef(nextRef);
                                }}
                              />
                            </div>
                          ) : choice.remote ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span className="flex justify-end text-muted-foreground">
                                    <CheckIcon
                                      role="img"
                                      aria-label="Remote only"
                                      className="size-3"
                                    />
                                  </span>
                                }
                              />
                              <TooltipPopup side="top">Remote only</TooltipPopup>
                            </Tooltip>
                          ) : null}
                        </div>
                      </ComboboxItem>
                    );
                  })}
                </ComboboxList>
              </ComboboxPopup>
            </Combobox>
          </div>
        )}
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-1 [-webkit-app-region:no-drag]">
        {codeViewFiles.length > 0 || (!selectedTurn && selectedGitSource?.files?.length) ? (
          <DiffStatLabel
            additions={diffLineStat.additions}
            deletions={diffLineStat.deletions}
            className="mr-1 text-2xs"
            layout="inline"
          />
        ) : null}
        {canRefreshGitDiff && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={isRefreshingDiff ? "Refreshing diff" : "Refresh diff"}
                  onClick={refreshDiffFromUserAction}
                />
              }
            >
              <RefreshIcon size="sm" refreshing={isRefreshingDiff} />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {isRefreshingDiff ? "Refreshing diff…" : "Refresh diff"}
            </TooltipPopup>
          </Tooltip>
        )}
        {diffFileKeys.length > 0 && (
          <span
            data-diff-viewed-progress=""
            className="mr-1 text-2xs tabular-nums text-muted-foreground"
            aria-label={`${viewedFileCount} of ${diffFileKeys.length} files viewed`}
          >
            {`${viewedFileCount}/${diffFileKeys.length} viewed`}
          </span>
        )}
        {diffHunkTargets.length > 0 && (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Previous hunk ([c)"
                    onClick={() => navigateDiffHunk(-1)}
                  />
                }
              >
                <ArrowUpIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="top">Previous hunk ([c)</TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Next hunk (]c)"
                    onClick={() => navigateDiffHunk(1)}
                  />
                }
              >
                <ArrowDownIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="top">Next hunk (]c)</TooltipPopup>
            </Tooltip>
          </>
        )}
        {diffFileKeys.length > 1 && (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Previous file ([f)"
                    onClick={() => navigateDiffFile(-1)}
                  />
                }
              >
                <ChevronUpIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="top">Previous file ([f)</TooltipPopup>
            </Tooltip>
            <span
              data-diff-file-position=""
              className="px-0.5 text-2xs tabular-nums text-muted-foreground"
            >
              {`${activeNavigatedFileIndex >= 0 ? activeNavigatedFileIndex + 1 : 0}/${diffFileKeys.length}`}
            </span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Next file (]f)"
                    onClick={() => navigateDiffFile(1)}
                  />
                }
              >
                <ChevronDownIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="top">Next file (]f)</TooltipPopup>
            </Tooltip>
          </>
        )}
        {diffFileKeys.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
                  onClick={toggleDiffFileCollapse}
                />
              }
            >
              <MorphIcon
                className="size-3.5"
                icon={allDiffFilesCollapsed ? ChevronsUpDown : ChevronsDownUp}
              />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
            </TooltipPopup>
          </Tooltip>
        )}
        <ToggleGroup
          aria-label="Diff layout"
          className="shrink-0"
          variant="segmented"
          value={[diffLayout]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "stacked" || next === "split") {
              updateClientSettings({ diffLayout: next });
            }
          }}
        >
          <Toggle aria-label="Stacked diff view" value="stacked">
            <Rows3Icon className="size-3.5" />
          </Toggle>
          <Toggle aria-label="Split diff view" value="split">
            <Columns2Icon className="size-3.5" />
          </Toggle>
        </ToggleGroup>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                aria-label={wordWrap ? "Disable diff line wrapping" : "Enable diff line wrapping"}
                variant="ghost"
                size="sm"
                pressed={wordWrap}
                onPressedChange={(pressed) => {
                  void updateClientSettings({ wordWrap: Boolean(pressed) });
                }}
              />
            }
          >
            <TextWrapIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                aria-label={
                  diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"
                }
                variant="ghost"
                size="sm"
                pressed={diffIgnoreWhitespace}
                onPressedChange={(pressed) => {
                  void updateClientSettings({ diffIgnoreWhitespace: Boolean(pressed) });
                }}
              />
            }
          >
            <PilcrowIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
          </TooltipPopup>
        </Tooltip>
        {diffFileKeys.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  aria-label={fileTreeOpen ? "Hide file tree" : "Show file tree"}
                  variant="ghost"
                  size="sm"
                  pressed={fileTreeOpen}
                  onPressedChange={(pressed) => setFileTreeOpen(Boolean(pressed))}
                />
              }
            >
              <FolderTreeIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {fileTreeOpen ? "Hide file tree" : "Show file tree"}
            </TooltipPopup>
          </Tooltip>
        )}
      </div>
    </>
  );

  return (
    <DiffPanelShell mode={mode} header={headerRow} onKeyDown={handleDiffPanelKeyDown}>
      {!activeThread ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          Select a thread to inspect turn diffs.
        </div>
      ) : !isGitRepo ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          Turn diffs are unavailable because this project is not a git repository.
        </div>
      ) : selectedRunId !== null && orderedTurnDiffSummaries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          No completed turns yet.
        </div>
      ) : selectedRunId === null && !canReadFiles ? (
        fileAccess.isPending ? (
          <DiffPanelLoadingState label="Checking file access..." />
        ) : (
          <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
            {fileAccess.error ?? "This connection cannot read local diffs."}
          </div>
        )
      ) : (
        <>
          <div
            data-diff-panel-body=""
            tabIndex={-1}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background focus:outline-none"
          >
            {isSelectedPatchTruncated && !lazySource && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                This preview exceeds the size limit. Changes shown are incomplete.
                {selectedGitSource?.files ? " Totals include all changes." : ""}
              </p>
            )}
            {selectedPatchError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 border-b border-border/70 bg-destructive/5 px-3 py-2 text-2xs text-error"
              >
                <p className="min-w-0 flex-1">{selectedPatchError}</p>
                <Button type="button" size="xs" variant="outline" onClick={retrySelectedPatch}>
                  Retry
                </Button>
              </div>
            )}
            {!renderablePatch && !lazySource ? (
              isLoadingSelectedPatch ? (
                <DiffPanelLoadingState
                  label={
                    selectedTurn
                      ? "Loading checkpoint diff..."
                      : selectedGitScope === "unstaged"
                        ? "Loading uncommitted changes..."
                        : "Loading changes..."
                  }
                />
              ) : selectedPatchError ? null : (
                <div className="flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground/70">
                  <p>
                    {hasNoNetChanges
                      ? "No net changes in this selection."
                      : "No patch available for this selection."}
                  </p>
                </div>
              )
            ) : lazySource || renderablePatch?.kind === "files" ? (
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div
                  className="min-h-0 min-w-0 flex-1"
                  onClickCapture={(event) => {
                    const composedPath = event.nativeEvent.composedPath?.() ?? [];
                    for (const node of composedPath) {
                      if (!(node instanceof HTMLElement)) continue;
                      // Header controls keep their own actions. In particular, the chevron must
                      // not also trigger the row handler or the two toggles cancel each other.
                      if (node instanceof HTMLButtonElement || node instanceof HTMLAnchorElement) {
                        return;
                      }
                    }
                    const title = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-title"),
                    );
                    const filePath = title?.textContent;
                    // The filename remains the explicit "open in editor" affordance.
                    if (filePath) {
                      openDiffFile(filePath);
                      return;
                    }
                    const header = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-diffs-header"),
                    );
                    const headerFilePath = header?.querySelector("[data-title]")?.textContent;
                    if (!headerFilePath) return;
                    const file = codeViewFiles.find(
                      (candidate) => candidate.filePath === headerFilePath,
                    );
                    if (file) toggleDiffFileCollapsed(file.fileKey);
                  }}
                  onContextMenuCapture={(event) => {
                    const composedPath = event.nativeEvent.composedPath?.() ?? [];
                    const title = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-title"),
                    );
                    const filePath = title?.textContent?.trim();
                    if (!filePath) return;
                    event.preventDefault();
                    onFileContextMenu(
                      {
                        environmentId: activeThread?.environmentId ?? null,
                        filePath,
                        workspaceRoot: activeCwd,
                        repositoryRoot: activeRepositoryRoot,
                      },
                      event,
                    );
                  }}
                >
                  <AnnotatableCodeView
                    key={collapseScopeKey ?? reviewSectionId}
                    environmentId={activeThread?.environmentId}
                    projectId={activeThread?.projectId}
                    viewerRef={setCodeView}
                    codeViewKey={`${codeViewMountKey}:${lazySource ? filePatchScope : "preview"}`}
                    className="h-full min-h-0 overflow-auto"
                    files={codeViewFiles}
                    renderCodeViewFooter={renderLoadingBoundary}
                    sectionId={reviewSectionId}
                    sectionTitle={reviewSectionTitle}
                    composerDraftTarget={composerDraftTarget}
                    renderHeaderFilenameSuffix={renderHeaderFilenameSuffix}
                    {...(lazySource
                      ? {
                          unsafeCSSExtra:
                            "[data-additions-count], [data-deletions-count] { display: none; }",
                          renderHeaderMetadata: renderLazyHeaderMetadata,
                        }
                      : {})}
                    onRevealSearchMatch={unfoldDiffFile}
                    renderHeaderPrefix={renderHeaderPrefix}
                    options={annotatableCodeViewOptions}
                  />
                </div>
                {fileTreeOpen ? (
                  <aside className="flex w-[min(16rem,40%)] min-w-40 shrink-0 border-l border-border/60">
                    <DiffFileTree
                      ariaLabel={`${reviewSectionTitle} files`}
                      entries={fileTreeEntries}
                      selectedPath={syncedTreeSelectedPath}
                      revealRequestId={selectedFileRevealRequestId}
                      onSelectFile={revealDiffFile}
                    />
                  </aside>
                ) : null}
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <div className="space-y-2">
                  <p className="text-2xs text-muted-foreground/75">
                    {renderablePatch?.kind === "raw" ? renderablePatch.reason : null}
                  </p>
                  <pre
                    className={cn(
                      "max-h-[72vh] rounded-md border border-border/70 bg-background/70 p-3 font-mono text-2xs leading-relaxed text-muted-foreground/90",
                      wordWrap
                        ? "overflow-auto whitespace-pre-wrap wrap-break-word"
                        : "overflow-auto",
                    )}
                  >
                    {renderablePatch?.kind === "raw" ? renderablePatch.text : null}
                  </pre>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </DiffPanelShell>
  );
}
