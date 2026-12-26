import { describe, expect, it } from "vite-plus/test";

import {
  AUTO_COLLAPSE_LARGE_DIFF_LINE_THRESHOLD,
  areAllDiffFilesCollapsed,
  formatDiffAutoCollapseBadge,
  getDiffAutoCollapseReason,
  shouldAutoCollapseDiffFile,
  toggleAllDiffFiles,
} from "./diffCollapse";

const FILE_KEYS = ["src/app.ts", "src/index.ts"];
const FIRST_FILE_KEY = FILE_KEYS[0]!;

describe("diff collapse controls", () => {
  it("reports whether every rendered file is collapsed", () => {
    expect(areAllDiffFilesCollapsed(FILE_KEYS, new Set(FILE_KEYS))).toBe(true);
    expect(areAllDiffFilesCollapsed(FILE_KEYS, new Set([FIRST_FILE_KEY]))).toBe(false);
    expect(areAllDiffFilesCollapsed([], new Set())).toBe(false);
  });

  it("collapses all files when any rendered file is expanded", () => {
    expect(toggleAllDiffFiles(FILE_KEYS, new Set([FIRST_FILE_KEY]))).toEqual(new Set(FILE_KEYS));
  });

  it("expands all files when every rendered file is collapsed", () => {
    expect(toggleAllDiffFiles(FILE_KEYS, new Set(FILE_KEYS))).toEqual(new Set());
  });
});

describe("shouldAutoCollapseDiffFile", () => {
  it.each([
    "pnpm-lock.yaml",
    "apps/web/package-lock.json",
    "yarn.lock",
    "rust/Cargo.lock",
    "python\\poetry.lock",
    "uv.lock",
    "services/api/go.sum",
  ])("auto-collapses lockfile %s", (filePath) => {
    expect(shouldAutoCollapseDiffFile({ filePath })).toBe(true);
    expect(getDiffAutoCollapseReason({ filePath })).toBe("lockfile");
  });

  it.each([
    "dist/bundle.min.js",
    "public/styles.min.css",
    "dist/app.js.map",
    "src/__snapshots__/App.test.tsx.snap",
    "src/schema.generated.ts",
  ])("auto-collapses minified, map, snapshot, and generated file %s", (filePath) => {
    expect(shouldAutoCollapseDiffFile({ filePath })).toBe(true);
    expect(getDiffAutoCollapseReason({ filePath })).toBe("generated");
  });

  it("auto-collapses massive diffs strictly exceeding 500 changed lines", () => {
    expect(
      shouldAutoCollapseDiffFile({
        filePath: "src/large.ts",
        changedLines: AUTO_COLLAPSE_LARGE_DIFF_LINE_THRESHOLD,
      }),
    ).toBe(false);
    expect(
      shouldAutoCollapseDiffFile({
        filePath: "src/large.ts",
        changedLines: AUTO_COLLAPSE_LARGE_DIFF_LINE_THRESHOLD + 1,
      }),
    ).toBe(true);
    expect(
      getDiffAutoCollapseReason({
        filePath: "src/large.ts",
        changedLines: 750,
      }),
    ).toBe("large");
    expect(formatDiffAutoCollapseBadge("large", 750)).toBe("Large diff (750 lines) · Show");
  });

  it("leaves ordinary source files expanded by default", () => {
    expect(shouldAutoCollapseDiffFile({ filePath: "src/App.tsx", changedLines: 42 })).toBe(false);
    expect(shouldAutoCollapseDiffFile({ filePath: "package.json", changedLines: 10 })).toBe(false);
    expect(shouldAutoCollapseDiffFile({ filePath: "README.md" })).toBe(false);
  });
});
