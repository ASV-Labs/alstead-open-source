import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { parseDiffFromFile } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs/types";

const binaryFileDiffs = new WeakSet<FileDiffMetadata>();
const BINARY_PATCH_MARKER_RE = /^(?:Binary files .+ differ|GIT binary patch)$/m;

function splitPatchFileBlocks(patch: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let started = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      if (current.length > 0) {
        blocks.push(current.join("\n"));
      }
      current = [line];
      started = true;
      continue;
    }
    if (!started) continue;
    current.push(line);
  }
  if (current.length > 0) {
    blocks.push(current.join("\n"));
  }
  return blocks;
}

function copyBinaryFlag(source: FileDiffMetadata, target: FileDiffMetadata): FileDiffMetadata {
  if (binaryFileDiffs.has(source)) {
    binaryFileDiffs.add(target);
  }
  return target;
}

function isBinaryFileDiff(fileDiff: FileDiffMetadata): boolean {
  if (binaryFileDiffs.has(fileDiff)) return true;
  if (fileDiff.hunks.length > 0) return false;
  if (fileDiff.type !== "change") return false;
  if (fileDiff.prevMode && fileDiff.mode && fileDiff.prevMode !== fileDiff.mode) return false;
  return Boolean(
    fileDiff.prevObjectId && fileDiff.newObjectId && fileDiff.prevObjectId !== fileDiff.newObjectId,
  );
}

const DIFF_THEME_NAMES = {
  light: "pierre-light",
  dark: "pierre-dark",
} as const;

export type DiffThemeName = (typeof DIFF_THEME_NAMES)[keyof typeof DIFF_THEME_NAMES];

export function resolveDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  return theme === "dark" ? DIFF_THEME_NAMES.dark : DIFF_THEME_NAMES.light;
}

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const SECONDARY_HASH_SEED = 0x9e3779b9;
const SECONDARY_HASH_MULTIPLIER = 0x85ebca6b;

export function fnv1a32(
  input: string,
  seed = FNV_OFFSET_BASIS_32,
  multiplier = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

export function buildPatchCacheKey(patch: string, scope = "diff-panel"): string {
  const normalizedPatch = patch.trim();
  const primary = fnv1a32(normalizedPatch, FNV_OFFSET_BASIS_32, FNV_PRIME_32).toString(36);
  const secondary = fnv1a32(
    normalizedPatch,
    SECONDARY_HASH_SEED,
    SECONDARY_HASH_MULTIPLIER,
  ).toString(36);
  return `${scope}:${normalizedPatch.length}:${primary}:${secondary}`;
}

export type RenderablePatch =
  | {
      kind: "files";
      files: FileDiffMetadata[];
      sourceFiles: FileDiffMetadata[];
    }
  | {
      kind: "raw";
      text: string;
      reason: string;
    };

export interface DiffLineStat {
  additions: number;
  deletions: number;
}

export function getDiffLineStat(files: ReadonlyArray<FileDiffMetadata>): DiffLineStat {
  return files.reduce<DiffLineStat>(
    (total, file) => {
      for (const hunk of file.hunks) {
        total.additions += hunk.additionLines;
        total.deletions += hunk.deletionLines;
      }

      return total;
    },
    { additions: 0, deletions: 0 },
  );
}

interface RenderablePatchOptions {
  ignoreWhitespace?: boolean;
  /**
   * Pierre's partial-patch parser keeps hunk render starts in source-file
   * coordinates. Its virtualizer iterates partial patches as compact rows, so
   * review diffs need compact render starts while retaining collapsedBefore
   * for the "N unmodified lines" separator.
   */
  compactPartialHunkOffsets?: boolean;
}

function hideWhitespaceChanges(file: FileDiffMetadata): FileDiffMetadata {
  let splitDelta = 0;
  let unifiedDelta = 0;
  const hunks = file.hunks.map((hunk) => {
    const oldContents = file.deletionLines
      .slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount)
      .map((line) => `${line.replace(/\s/g, "")}\n`)
      .join("");
    const newContents = file.additionLines
      .slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount)
      .map((line) => `${line.replace(/\s/g, "")}\n`)
      .join("");
    const filtered = parseDiffFromFile(
      { name: file.name, contents: oldContents },
      { name: file.name, contents: newContents },
      { context: Infinity },
    ).hunks[0];
    const next = {
      ...hunk,
      additionLines: filtered?.additionLines ?? 0,
      deletionLines: filtered?.deletionLines ?? 0,
      hunkContent: filtered
        ? filtered.hunkContent.map((content) => ({
            ...content,
            additionLineIndex: content.additionLineIndex + hunk.additionLineIndex,
            deletionLineIndex: content.deletionLineIndex + hunk.deletionLineIndex,
          }))
        : [
            {
              type: "context" as const,
              lines: hunk.additionCount,
              additionLineIndex: hunk.additionLineIndex,
              deletionLineIndex: hunk.deletionLineIndex,
            },
          ],
      splitLineStart: hunk.splitLineStart + splitDelta,
      unifiedLineStart: hunk.unifiedLineStart + unifiedDelta,
      splitLineCount: filtered?.splitLineCount ?? hunk.additionCount,
      unifiedLineCount: filtered?.unifiedLineCount ?? hunk.additionCount,
    };
    splitDelta += next.splitLineCount - hunk.splitLineCount;
    unifiedDelta += next.unifiedLineCount - hunk.unifiedLineCount;
    return next;
  });
  return copyBinaryFlag(file, {
    ...file,
    hunks,
    splitLineCount: file.splitLineCount + splitDelta,
    unifiedLineCount: file.unifiedLineCount + unifiedDelta,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:ignore-whitespace` } : {}),
  });
}

function compactPartialHunkOffsets(file: FileDiffMetadata): FileDiffMetadata {
  if (!file.isPartial) return file;

  let splitLineStart = 0;
  let unifiedLineStart = 0;
  const hunks = file.hunks.map((hunk) => {
    const compactHunk = {
      ...hunk,
      splitLineStart,
      unifiedLineStart,
    };
    splitLineStart += hunk.splitLineCount;
    unifiedLineStart += hunk.unifiedLineCount;
    return compactHunk;
  });

  return copyBinaryFlag(file, {
    ...file,
    hunks,
    splitLineCount: splitLineStart,
    unifiedLineCount: unifiedLineStart,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:compact-partial` } : {}),
  });
}

export function getRenderablePatch(
  patch: string | undefined,
  cacheScope = "diff-panel",
  options: RenderablePatchOptions = {},
): RenderablePatch | null {
  if (!patch) return null;
  const normalizedPatch = patch.trim();
  if (normalizedPatch.length === 0) return null;

  try {
    const parsedPatches = parsePatchFiles(
      normalizedPatch,
      buildPatchCacheKey(normalizedPatch, cacheScope),
    );
    const sourceFiles = parsedPatches.flatMap((parsedPatch) => parsedPatch.files);
    const patchBlocks = splitPatchFileBlocks(normalizedPatch);
    if (patchBlocks.length === sourceFiles.length) {
      for (let index = 0; index < sourceFiles.length; index += 1) {
        const block = patchBlocks[index];
        const file = sourceFiles[index];
        if (block && file && BINARY_PATCH_MARKER_RE.test(block)) {
          binaryFileDiffs.add(file);
        }
      }
    }
    const files = sourceFiles.map((file) => {
      const filtered = options.ignoreWhitespace ? hideWhitespaceChanges(file) : file;
      return options.compactPartialHunkOffsets ? compactPartialHunkOffsets(filtered) : filtered;
    });
    if (files.length > 0) {
      return { kind: "files", files, sourceFiles };
    }

    return {
      kind: "raw",
      text: normalizedPatch,
      reason: "Unsupported diff format. Showing raw patch.",
    };
  } catch {
    return {
      kind: "raw",
      text: normalizedPatch,
      reason: "Failed to parse patch. Showing raw patch.",
    };
  }
}

/**
 * The file's own name. Git quotes and escapes a name holding a tab, a newline, a quote or a
 * backslash, and the parser decodes it, so this is the name the host knows the file by.
 */
export function resolveFileDiffPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.name ?? fileDiff.prevName ?? "";
}

/**
 * What the file was called before the change. Only a rename makes it differ from the current
 * path, and the hosts that resolve a diff position against both sides need both names.
 */
export function resolveFileDiffPreviousPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.prevName ?? fileDiff.name ?? "";
}

/**
 * Stable across re-renders of the same file, distinct for every block in a
 * patch. A type change (regular file to symlink) arrives as a deletion and an
 * addition of the same path, so the change type is part of the identity.
 */
export function buildFileDiffIdentityKey(fileDiff: FileDiffMetadata): string {
  return `${resolveFileDiffPreviousPath(fileDiff)}\u0000${resolveFileDiffPath(fileDiff)}\u0000${fileDiff.type}`;
}

export function buildFileDiffRenderKey(fileDiff: FileDiffMetadata): string {
  const cacheKey = fileDiff.cacheKey;
  if (!cacheKey) return `${fileDiff.prevName ?? "none"}:${fileDiff.name}`;

  return cacheKey.endsWith(":hydrated") ? cacheKey.slice(0, -":hydrated".length) : cacheKey;
}

function hashFileDiffPart(hash: number, value: string | number | boolean | undefined): number {
  const serialized = value === undefined ? "undefined" : String(value);
  const withLength = fnv1a32(`${typeof value}:${serialized.length}:`, hash);
  return fnv1a32(serialized, withLength);
}

/**
 * Content-only version for CodeView reconciliation. Pierre's cache key includes
 * the whole patch, so using it here would repaint every file when one changes.
 */
export function buildFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  let hash = FNV_OFFSET_BASIS_32;
  const append = (value: string | number | boolean | undefined) => {
    hash = hashFileDiffPart(hash, value);
  };

  append(fileDiff.name);
  append(fileDiff.prevName);
  append(fileDiff.lang);
  append(fileDiff.newObjectId);
  append(fileDiff.prevObjectId);
  append(fileDiff.mode);
  append(fileDiff.prevMode);
  append(fileDiff.type);
  append(fileDiff.isPartial);
  append(fileDiff.splitLineCount);
  append(fileDiff.unifiedLineCount);

  for (const line of fileDiff.additionLines) append(line);
  for (const line of fileDiff.deletionLines) append(line);
  for (const hunk of fileDiff.hunks) {
    append(hunk.collapsedBefore);
    append(hunk.additionStart);
    append(hunk.additionCount);
    append(hunk.additionLines);
    append(hunk.additionLineIndex);
    append(hunk.deletionStart);
    append(hunk.deletionCount);
    append(hunk.deletionLines);
    append(hunk.deletionLineIndex);
    append(hunk.hunkContext);
    append(hunk.hunkSpecs);
    append(hunk.splitLineStart);
    append(hunk.splitLineCount);
    append(hunk.unifiedLineStart);
    append(hunk.unifiedLineCount);
    append(hunk.noEOFCRAdditions);
    append(hunk.noEOFCRDeletions);
    for (const content of hunk.hunkContent) {
      append(content.type);
      append(content.additionLineIndex);
      append(content.deletionLineIndex);
      append(content.type === "change" ? content.additions : content.lines);
      append(content.type === "change" ? content.deletions : undefined);
    }
  }

  return hash;
}

export function getDiffCollapseIconClassName(fileDiff: FileDiffMetadata): string {
  switch (fileDiff.type) {
    case "new":
      return "text-[var(--diffs-addition-base)]";
    case "deleted":
      return "text-[var(--diffs-deletion-base)]";
    case "change":
    case "rename-pure":
    case "rename-changed":
      return "text-[var(--diffs-modified-base)]";
    default:
      return "text-muted-foreground/80";
  }
}

/**
 * Formats a parsed `FileDiffMetadata` back into a standard unified diff patch
 * suitable for copying to the clipboard or applying with `git apply`.
 */
export function formatFileDiffAsUnifiedPatch(fileDiff: FileDiffMetadata): string {
  const oldPath = fileDiff.prevName ?? fileDiff.name ?? "file";
  const newPath = fileDiff.name ?? fileDiff.prevName ?? "file";
  const stripTrailingNewline = (line: string) =>
    line.endsWith("\r\n") ? line.slice(0, -2) : line.endsWith("\n") ? line.slice(0, -1) : line;
  const isRename =
    fileDiff.type === "rename-pure" ||
    fileDiff.type === "rename-changed" ||
    (fileDiff.prevName !== undefined && fileDiff.prevName !== fileDiff.name);
  const isBinary = isBinaryFileDiff(fileDiff);
  const oldHeader = fileDiff.type === "new" ? "/dev/null" : `a/${oldPath}`;
  const newHeader = fileDiff.type === "deleted" ? "/dev/null" : `b/${newPath}`;

  const lines: string[] = [`diff --git a/${oldPath} b/${newPath}`];
  if (isRename) {
    if (fileDiff.type === "rename-pure" && fileDiff.hunks.length === 0) {
      lines.push("similarity index 100%");
    }
    lines.push(`rename from ${oldPath}`, `rename to ${newPath}`);
  }
  if (fileDiff.prevObjectId && fileDiff.newObjectId) {
    const modeSuffix = fileDiff.mode ? ` ${fileDiff.mode}` : "";
    lines.push(`index ${fileDiff.prevObjectId}..${fileDiff.newObjectId}${modeSuffix}`);
  }

  if (isBinary) {
    lines.push(`Binary files ${oldHeader} and ${newHeader} differ`);
    return `${lines.join("\n")}\n`;
  }

  if (fileDiff.type === "rename-pure" && fileDiff.hunks.length === 0) {
    return `${lines.join("\n")}\n`;
  }

  lines.push(`--- ${oldHeader}`, `+++ ${newHeader}`);

  for (const hunk of fileDiff.hunks) {
    const header =
      hunk.hunkSpecs?.trim() ||
      `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@${
        hunk.hunkContext ? ` ${hunk.hunkContext}` : ""
      }`;
    lines.push(header);

    const lastBlockIndex = hunk.hunkContent.length - 1;
    let lastDeletionBlockIndex = -1;
    let lastAdditionBlockIndex = -1;
    for (let blockIndex = 0; blockIndex < hunk.hunkContent.length; blockIndex += 1) {
      const block = hunk.hunkContent[blockIndex];
      if (block?.type === "change") {
        if (block.deletions > 0) lastDeletionBlockIndex = blockIndex;
        if (block.additions > 0) lastAdditionBlockIndex = blockIndex;
      }
    }
    const endsWithContext =
      lastBlockIndex >= 0 && hunk.hunkContent[lastBlockIndex]?.type === "context";

    for (let blockIndex = 0; blockIndex < hunk.hunkContent.length; blockIndex += 1) {
      const block = hunk.hunkContent[blockIndex];
      if (!block) continue;
      if (block.type === "context") {
        for (let i = 0; i < block.lines; i += 1) {
          const line =
            fileDiff.additionLines[block.additionLineIndex + i] ??
            fileDiff.deletionLines[block.deletionLineIndex + i] ??
            "";
          lines.push(` ${stripTrailingNewline(line)}`);
        }
        if (
          blockIndex === lastBlockIndex &&
          block.lines > 0 &&
          (hunk.noEOFCRAdditions || hunk.noEOFCRDeletions)
        ) {
          lines.push("\\ No newline at end of file");
        }
      } else {
        for (let i = 0; i < block.deletions; i += 1) {
          const line = fileDiff.deletionLines[block.deletionLineIndex + i] ?? "";
          lines.push(`-${stripTrailingNewline(line)}`);
        }
        if (!endsWithContext && hunk.noEOFCRDeletions && blockIndex === lastDeletionBlockIndex) {
          lines.push("\\ No newline at end of file");
        }
        for (let i = 0; i < block.additions; i += 1) {
          const line = fileDiff.additionLines[block.additionLineIndex + i] ?? "";
          lines.push(`+${stripTrailingNewline(line)}`);
        }
        if (!endsWithContext && hunk.noEOFCRAdditions && blockIndex === lastAdditionBlockIndex) {
          lines.push("\\ No newline at end of file");
        }
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Maps every diff/file surface the @pierre/diffs renderer paints onto the
 * app's code tokens, so themed palettes reach the code body, gutter, and
 * row tints instead of the renderer's bundled colors. Shared by the diff
 * panel and the file preview.
 */
export const DIFF_SURFACE_THEME_UNSAFE_CSS = `
[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-sans) !important;
  --diffs-font-family: var(--font-mono) !important;
  --diffs-bg: var(--code-background) !important;
  --diffs-light-bg: var(--code-background) !important;
  --diffs-dark-bg: var(--code-background) !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;

  /* Gutter, context, and row tints all derive from the code surface the diff
     body sits on — mixing from the canvas leaves the gutter looking unthemed
     when a palette separates the two. */
  --diffs-bg-context-override: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--code-background) 94%, var(--code-foreground));
  --diffs-bg-separator-override: color-mix(
    in srgb,
    var(--code-background) 95%,
    var(--code-foreground)
  );
  --diffs-bg-buffer-override: color-mix(in srgb, var(--code-background) 90%, var(--code-foreground));

  --diffs-bg-addition-override: light-dark(
    color-mix(in srgb, var(--code-background) 50%, var(--diff-addition)),
    color-mix(in srgb, var(--code-background) 70%, var(--diff-addition))
  );
  --diffs-bg-addition-number-override: light-dark(
    color-mix(in srgb, var(--code-background) 35%, var(--diff-addition)),
    color-mix(in srgb, var(--code-background) 60%, var(--diff-addition))
  );
  --diffs-bg-addition-hover-override: color-mix(in srgb, var(--code-background) 85%, var(--diff-addition));
  --diffs-bg-addition-emphasis-override: color-mix(
    in srgb,
    var(--code-background) 80%,
    var(--diff-addition)
  );

  --diffs-bg-deletion-override: light-dark(
    color-mix(in srgb, var(--code-background) 50%, var(--diff-deletion)),
    color-mix(in srgb, var(--code-background) 70%, var(--diff-deletion))
  );
  --diffs-bg-deletion-number-override: light-dark(
    color-mix(in srgb, var(--code-background) 35%, var(--diff-deletion)),
    color-mix(in srgb, var(--code-background) 60%, var(--diff-deletion))
  );
  --diffs-bg-deletion-hover-override: color-mix(
    in srgb,
    var(--code-background) 85%,
    var(--diff-deletion)
  );
  --diffs-bg-deletion-emphasis-override: color-mix(
    in srgb,
    var(--code-background) 80%,
    var(--diff-deletion)
  );

  background-color: var(--diffs-bg) !important;
  color: var(--code-foreground) !important;
}
`;
