import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@alstead/contracts";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { fnv1a32, resolveFileDiffPath } from "~/lib/diffRendering";
import {
  buildDiffReviewComment,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { nextFileCommentId } from "../files/fileCommentAnnotations";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";

interface DiffCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  range: SelectedLineRange;
  rangeLabel: string;
  text: string;
}

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;
const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];

function annotationSide(range: SelectedLineRange): AnnotationSide {
  return (range.endSide ?? range.side) === "deletions" ? "deletions" : "additions";
}

function appendAnnotationEntry(
  annotations: ReadonlyArray<DiffCommentLineAnnotation>,
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): DiffCommentLineAnnotation[] {
  const side = annotationSide(range);
  const annotationIndex = annotations.findIndex(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (annotationIndex < 0) {
    return [
      ...annotations,
      {
        side,
        lineNumber: range.end,
        metadata: { entries: [entry] },
      },
    ];
  }
  return annotations.map((annotation, index) =>
    index === annotationIndex
      ? {
          ...annotation,
          metadata: { entries: [...annotation.metadata.entries, entry] },
        }
      : annotation,
  );
}

interface AnnotatableCodeViewProps {
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  codeViewKey: string;
  files: ReadonlyArray<{
    fileDiff: FileDiffMetadata;
    filePath: string;
    fileKey: string;
    fileVersion: number;
    collapsed: boolean;
  }>;
  sectionId: string;
  sectionTitle: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableCodeViewHandle>;
  className?: string;
  renderCodeViewFooter?: () => ReactNode;
  unsafeCSSExtra?: string;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderPrefix: (
    fileDiff: FileDiffMetadata,
    fileKey: string,
    collapsed: boolean,
  ) => ReactNode;
  /** Unfold a collapsed file that holds the find match being navigated to. */
  onRevealSearchMatch: (fileKey: string) => void;
}

interface DiffSelectionContext {
  item: CodeViewItem<DiffCommentAnnotationGroup>;
}

/**
 * Owns draft keystroke state locally while mirroring it to a parent ref so
 * typing in an inline review comment never re-renders AnnotatableCodeView or
 * recreates StyledDiffCodeView options/callbacks, while still preserving the
 * unsaved draft text if the file folds and unfolds.
 */
function DraftCommentAnnotation({
  environmentId,
  projectId,
  ownerKey,
  rangeLabel,
  readDraftText,
  writeDraftText,
  onCancel,
  onComment,
  onDelete,
}: {
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  ownerKey: string;
  rangeLabel: string;
  readDraftText: () => string;
  writeDraftText: (text: string) => void;
  onCancel: () => void;
  onComment: (text: string) => void;
  onDelete: () => void;
}) {
  const [text, setText] = useState(readDraftText);
  const handleTextChange = useCallback(
    (nextText: string) => {
      writeDraftText(nextText);
      setText(nextText);
    },
    [writeDraftText],
  );
  return (
    <DiffCommentAnnotation
      environmentId={environmentId}
      projectId={projectId}
      ownerKey={ownerKey}
      kind="draft"
      rangeLabel={rangeLabel}
      text={text}
      onTextChange={handleTextChange}
      onCancel={onCancel}
      onComment={onComment}
      onDelete={onDelete}
    />
  );
}

export function AnnotatableCodeView({
  environmentId,
  projectId,
  codeViewKey,
  files,
  sectionId,
  sectionTitle,
  composerDraftTarget,
  options,
  viewerRef,
  className,
  renderCodeViewFooter,
  unsafeCSSExtra,
  renderHeaderMetadata,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onRevealSearchMatch,
}: AnnotatableCodeViewProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  const [draft, setDraft] = useState<{
    fileKey: string;
    annotation: DiffCommentLineAnnotation;
  } | null>(null);
  const draftTextRef = useRef("");
  const selectedLinesRef = useRef<{ id: string; range: SelectedLineRange } | null>(null);
  useEffect(() => {
    selectedLinesRef.current = selectedLines;
  }, [selectedLines]);
  const readDraftText = useCallback(() => draftTextRef.current, []);
  const writeDraftText = useCallback((nextText: string) => {
    draftTextRef.current = nextText;
  }, []);

  const filesByKey = useMemo(() => new Map(files.map((file) => [file.fileKey, file])), [files]);
  // If the file owning an in-progress draft disappears on refresh/revert,
  // clear the stale draft immediately so commenting on remaining files is never locked out.
  const activeDraft = draft !== null && filesByKey.has(draft.fileKey) ? draft : null;
  useEffect(() => {
    if (draft !== null && !filesByKey.has(draft.fileKey)) {
      setDraft(null);
      setSelectedLines(null);
      draftTextRef.current = "";
    }
  }, [draft, filesByKey]);
  const items = useMemo<CodeViewDiffItem<DiffCommentAnnotationGroup>[]>(
    () =>
      files.map(({ fileDiff, filePath, fileKey, fileVersion, collapsed }) => {
        const persisted = reviewComments
          .filter(
            (comment) =>
              comment.sectionId === sectionId &&
              comment.filePath === filePath &&
              (comment.fenceLanguage ?? "diff") === "diff",
          )
          .reduce<DiffCommentLineAnnotation[]>((annotations, comment) => {
            const range = restoreDiffReviewCommentRange(fileDiff, comment);
            if (!range) return annotations;
            return appendAnnotationEntry(annotations, range, {
              id: comment.id,
              kind: "comment",
              range,
              rangeLabel: comment.rangeLabel,
              text: comment.text,
            });
          }, []);
        const annotations = collapsed
          ? []
          : activeDraft?.fileKey === fileKey
            ? [...persisted, activeDraft.annotation]
            : persisted;
        return {
          id: fileKey,
          type: "diff",
          fileDiff,
          annotations,
          collapsed,
          version: fnv1a32(
            `${fileVersion}:${collapsed ? "1" : "0"}:${annotations
              .flatMap((annotation) =>
                annotation.metadata.entries.map(
                  (entry) => `${entry.id}:${entry.rangeLabel}:${entry.text}`,
                ),
              )
              .join(":")}`,
          ),
        };
      }),
    [activeDraft, files, reviewComments, sectionId],
  );

  const removeEntry = useCallback(
    (entryId: string) => {
      setSelectedLines(null);
      if (draft?.annotation.metadata.entries.some((entry) => entry.id === entryId)) {
        setDraft(null);
        draftTextRef.current = "";
      } else {
        removeReviewComment(composerDraftTarget, entryId);
      }
    },
    [composerDraftTarget, draft, removeReviewComment],
  );

  const submitEntry = useCallback(
    (entryId: string, text: string) => {
      const entry = draft?.annotation.metadata.entries.find(
        (candidate) => candidate.id === entryId,
      );
      const file = draft ? filesByKey.get(draft.fileKey) : undefined;
      if (!entry || !file) return;
      const comment = buildDiffReviewComment({
        id: entry.id,
        sectionId,
        sectionTitle,
        filePath: file.filePath,
        fileDiff: file.fileDiff,
        range: entry.range,
        text,
      });
      if (comment) addReviewComment(composerDraftTarget, comment);
      setSelectedLines(null);
      setDraft(null);
      draftTextRef.current = "";
    },
    [addReviewComment, composerDraftTarget, draft, filesByKey, sectionId, sectionTitle],
  );

  const beginComment = useCallback(
    (range: SelectedLineRange | null, context: DiffSelectionContext) => {
      if (!range) return;
      const item = context.item;
      if (item.type !== "diff") return;
      // Read from the item, not the file list, so this callback keeps its identity as
      // patches arrive; the viewer re-applies its options whenever it changes.
      const id = nextFileCommentId();
      const comment = buildDiffReviewComment({
        id,
        sectionId,
        sectionTitle,
        filePath: resolveFileDiffPath(item.fileDiff),
        fileDiff: item.fileDiff,
        range,
        text: "",
      });
      if (!comment) return;
      draftTextRef.current = "";
      setDraft({
        fileKey: item.id,
        annotation: {
          side: annotationSide(range),
          lineNumber: range.end,
          metadata: {
            entries: [{ id, kind: "draft", range, rangeLabel: comment.rangeLabel, text: "" }],
          },
        },
      });
    },
    [sectionId, sectionTitle],
  );

  const hasOpenComment = activeDraft !== null;
  const codeViewOptions = useMemo(() => {
    // @pierre/diffs throws if both onGutterUtilityClick and renderGutterUtility are set.
    const { onGutterUtilityClick: _ignored, ...rest } = options;
    return {
      ...rest,
      enableGutterUtility: !hasOpenComment,
      enableLineSelection: !hasOpenComment,
    };
  }, [hasOpenComment, options]);
  const handleRenderGutterUtility = useCallback(
    (
      getHoveredLine: () => { lineNumber: number; side?: AnnotationSide } | undefined,
      item: CodeViewItem<DiffCommentAnnotationGroup>,
    ) => (
      <button
        type="button"
        data-utility-button=""
        aria-label="Add review comment"
        className="pointer-events-auto flex size-[1lh] cursor-pointer items-center justify-center rounded-lg border-0 bg-primary p-0 text-primary-foreground shadow-xs"
        style={{ marginRight: "calc(-1lh + 1ch)" }}
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const hovered = getHoveredLine();
          const range: SelectedLineRange | null =
            selectedLinesRef.current?.range ??
            (hovered
              ? {
                  start: hovered.lineNumber,
                  end: hovered.lineNumber,
                  side: hovered.side ?? "additions",
                  endSide: hovered.side ?? "additions",
                }
              : null);
          beginComment(range, { item });
        }}
      >
        <Plus className="size-3.5" aria-hidden="true" />
      </button>
    ),
    [beginComment],
  );
  const handleRevealSearchMatch = useCallback(
    (item: CodeViewItem<DiffCommentAnnotationGroup>) => onRevealSearchMatch(item.id),
    [onRevealSearchMatch],
  );
  const handleRenderHeaderMetadata = useMemo(
    () =>
      renderHeaderMetadata
        ? (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
            item.type === "diff" ? renderHeaderMetadata(item.fileDiff) : null
        : undefined,
    [renderHeaderMetadata],
  );
  const handleRenderHeaderFilenameSuffix = useCallback(
    (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
      item.type === "diff" ? renderHeaderFilenameSuffix(item.fileDiff) : null,
    [renderHeaderFilenameSuffix],
  );
  const handleRenderHeaderPrefix = useCallback(
    (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
      item.type === "diff"
        ? renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true)
        : null,
    [renderHeaderPrefix],
  );
  const handleRenderAnnotation = useCallback(
    (annotation: DiffCommentLineAnnotation) => {
      const hasDraft = annotation.metadata.entries.some((entry) => entry.kind === "draft");
      return (
        <div className={hasDraft ? "py-1" : "divide-y divide-border/30 border-y border-border/30"}>
          {annotation.metadata.entries.map((entry) => {
            const ownerKey = JSON.stringify([
              environmentId,
              composerDraftTarget,
              codeViewKey,
              entry.id,
            ]);
            if (entry.kind === "draft") {
              return (
                <DraftCommentAnnotation
                  key={entry.id}
                  environmentId={environmentId}
                  projectId={projectId}
                  ownerKey={ownerKey}
                  rangeLabel={entry.rangeLabel}
                  readDraftText={readDraftText}
                  writeDraftText={writeDraftText}
                  onCancel={() => removeEntry(entry.id)}
                  onComment={(text) => submitEntry(entry.id, text)}
                  onDelete={() => removeEntry(entry.id)}
                />
              );
            }
            return (
              <DiffCommentAnnotation
                key={entry.id}
                environmentId={environmentId}
                projectId={projectId}
                ownerKey={ownerKey}
                kind="comment"
                rangeLabel={entry.rangeLabel}
                text={entry.text}
                onCancel={() => removeEntry(entry.id)}
                onComment={(text) => submitEntry(entry.id, text)}
                onDelete={() => removeEntry(entry.id)}
              />
            );
          })}
        </div>
      );
    },
    [
      codeViewKey,
      composerDraftTarget,
      environmentId,
      projectId,
      readDraftText,
      removeEntry,
      submitEntry,
      writeDraftText,
    ],
  );

  return (
    <StyledDiffCodeView<DiffCommentAnnotationGroup>
      key={codeViewKey}
      {...(viewerRef ? { viewerRef } : {})}
      {...(className ? { className } : {})}
      {...(unsafeCSSExtra ? { unsafeCSSExtra } : {})}
      {...(handleRenderHeaderMetadata ? { renderHeaderMetadata: handleRenderHeaderMetadata } : {})}
      {...(renderCodeViewFooter ? { renderCodeViewFooter } : {})}
      items={items}
      selectedLines={selectedLines}
      onSelectedLinesChange={setSelectedLines}
      onRevealSearchMatch={handleRevealSearchMatch}
      options={codeViewOptions}
      renderHeaderFilenameSuffix={handleRenderHeaderFilenameSuffix}
      renderHeaderPrefix={handleRenderHeaderPrefix}
      renderAnnotation={handleRenderAnnotation}
      renderGutterUtility={handleRenderGutterUtility}
    />
  );
}
