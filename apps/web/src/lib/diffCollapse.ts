export type DiffAutoCollapseReason = "lockfile" | "generated" | "large";

export const AUTO_COLLAPSE_LARGE_DIFF_LINE_THRESHOLD = 500;

const LOCKFILE_BASENAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "go.sum",
  "composer.lock",
  "gemfile.lock",
  "bun.lock",
  "bun.lockb",
  "flake.lock",
]);

const GENERATED_SUFFIXES = [
  ".min.js",
  ".min.mjs",
  ".min.cjs",
  ".min.css",
  ".map",
  ".snap",
  ".pb.go",
];

function diffFileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").trim();
  const slashIndex = normalized.lastIndexOf("/");
  return (slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized).toLowerCase();
}

export function getDiffAutoCollapseReason(input: {
  readonly filePath: string;
  readonly changedLines?: number;
}): DiffAutoCollapseReason | null {
  const basename = diffFileBasename(input.filePath);
  if (LOCKFILE_BASENAMES.has(basename)) {
    return "lockfile";
  }
  if (
    GENERATED_SUFFIXES.some((suffix) => basename.endsWith(suffix)) ||
    basename.includes(".generated.")
  ) {
    return "generated";
  }
  if (
    typeof input.changedLines === "number" &&
    Number.isFinite(input.changedLines) &&
    input.changedLines > AUTO_COLLAPSE_LARGE_DIFF_LINE_THRESHOLD
  ) {
    return "large";
  }
  return null;
}

export function shouldAutoCollapseDiffFile(input: {
  readonly filePath: string;
  readonly changedLines?: number;
}): boolean {
  return getDiffAutoCollapseReason(input) !== null;
}

export function formatDiffAutoCollapseBadge(
  reason: DiffAutoCollapseReason,
  changedLines?: number,
): string {
  switch (reason) {
    case "lockfile":
      return "Lockfile · Show diff";
    case "generated":
      return "Generated · Show diff";
    case "large":
      return typeof changedLines === "number" && changedLines > 0
        ? `Large diff (${changedLines} lines) · Show`
        : "Large diff · Show";
  }
}

export function areAllDiffFilesCollapsed(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): boolean {
  return fileKeys.length > 0 && fileKeys.every((fileKey) => collapsedFileKeys.has(fileKey));
}

export function toggleAllDiffFiles(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): ReadonlySet<string> {
  return areAllDiffFilesCollapsed(fileKeys, collapsedFileKeys) ? new Set() : new Set(fileKeys);
}
