// @vitest-environment jsdom

import { EnvironmentId, ProjectId, ThreadId } from "@alstead/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@alstead/contracts/settings";
import type { FileDiffMetadata } from "@pierre/diffs";
import * as DateTime from "effect/DateTime";
import { act, createContext, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DraftId } from "~/composerDraftStore";

const state = vi.hoisted(() => ({
  settings: null as ClientSettings | null,
  updateClientSettings: vi.fn(),
  openInPreferredEditor: vi.fn(),
  openDiffFilePrimaryAction: vi.fn(),
  refreshPreview: vi.fn(),
  previewError: null as string | null,
  patch: "" as string | undefined,
  scrollTo: vi.fn(),
  lastCodeViewProps: null as {
    codeViewKey: string;
    files: ReadonlyArray<{
      fileDiff: FileDiffMetadata;
      filePath: string;
      fileKey: string;
      collapsed: boolean;
    }>;
    renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
    renderHeaderPrefix: (
      fileDiff: FileDiffMetadata,
      fileKey: string,
      collapsed: boolean,
    ) => ReactNode;
  } | null,
}));

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const PROJECT_ID = ProjectId.make("proj-1");

const EMPTY_MAP = new Map();
const GENERATED_AT = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const MOCK_CODE_VIEW_HANDLE = {
  getInstance: () => ({}),
  scrollTo: (...args: unknown[]) => state.scrollTo(...args),
};

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "server.config" ? null : EMPTY_MAP),
  RegistryContext: createContext(null),
}));
vi.mock("@tanstack/react-router", () => ({
  useParams: ({ select }: { select: (params: Record<string, string>) => unknown }) =>
    select({ environmentId: ENV_ID, threadId: THREAD_ID }),
}));
vi.mock("../hooks/useTheme", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }));
vi.mock("../hooks/useSettings", () => ({
  useClientSettings: (selector?: (settings: ClientSettings) => unknown) => {
    const current = state.settings ?? DEFAULT_CLIENT_SETTINGS;
    return selector ? selector(current) : current;
  },
  useUpdateClientSettings: () => state.updateClientSettings,
}));
vi.mock("../hooks/useLocalStorage", () => ({
  useLocalStorage: (_key: string, initial: unknown) => [initial, vi.fn()],
}));
vi.mock("../hooks/useTurnDiffSummaries", () => ({
  useTurnDiffSummaries: () => ({
    turnDiffSummaries: [],
    inferredCheckpointTurnCountByRunId: {},
  }),
}));
vi.mock("../hooks/useWorkspaceMutationRefresh", () => ({
  useWorkspaceMutationRefresh: () => undefined,
}));
vi.mock("../state/entities", () => ({
  useThreadShell: () => ({
    environmentId: ENV_ID,
    id: THREAD_ID,
    projectId: PROJECT_ID,
    worktreePath: "/repo",
  }),
  useThreadProjection: () => null,
  useProject: () => ({ workspaceRoot: "/repo", repositoryIdentity: null }),
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../editorPreferences", () => ({
  useOpenInPreferredEditor: () => state.openInPreferredEditor,
}));
vi.mock("../fileContextMenu", () => ({
  useFileContextMenuHandler: () => vi.fn(),
}));
vi.mock("../diffFileActions", () => ({
  openDiffFilePrimaryAction: (...args: unknown[]) => state.openDiffFilePrimaryAction(...args),
}));
vi.mock("~/lib/checkpointDiffState", () => ({
  useCheckpointDiff: () => ({ data: null, error: null, isPending: false }),
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => {
    if (!query) return { data: null, error: null, isPending: false, refresh: vi.fn() };
    const tagged = query as { __kind?: string };
    if (tagged.__kind === "vcs.status") {
      return { data: { isRepo: true }, error: null, isPending: false, refresh: vi.fn() };
    }
    if (tagged.__kind === "review.diffPreview") {
      return {
        data:
          state.patch !== undefined
            ? {
                cwd: "/repo",
                generatedAt: GENERATED_AT,
                sources: [
                  {
                    kind: "branch-range",
                    baseRef: "main",
                    headRef: "feat/ux",
                    diff: state.patch,
                    diffHash: "hash-1",
                    truncated: false,
                  },
                ],
              }
            : null,
        error: state.previewError,
        isPending: false,
        refresh: state.refreshPreview,
      };
    }
    return { data: { refs: [] }, error: null, isPending: false, refresh: vi.fn() };
  },
}));
vi.mock("../state/vcs", () => ({
  vcsEnvironment: {
    status: () => ({ __kind: "vcs.status" }),
    listRefs: () => ({ __kind: "vcs.listRefs" }),
  },
}));
vi.mock("../state/review", () => ({
  reviewEnvironment: {
    diffPreview: () => ({ __kind: "review.diffPreview" }),
    diffFileContents: "review.diffFileContents",
  },
}));
vi.mock("../state/server", () => ({
  serverEnvironment: { configValueAtom: () => "server.config" },
}));
vi.mock("./ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => (
    <>
      {render}
      {children}
    </>
  ),
  TooltipPopup: () => null,
}));
vi.mock("./diffs/AnnotatableCodeView", () => ({
  AnnotatableCodeView: (props: {
    codeViewKey: string;
    options?: Record<string, unknown>;
    viewerRef?: (
      handle: { getInstance: () => object; scrollTo: (...args: unknown[]) => unknown } | null,
    ) => void;
    files: ReadonlyArray<{
      fileDiff: FileDiffMetadata;
      filePath: string;
      fileKey: string;
      collapsed: boolean;
    }>;
    renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
    renderHeaderPrefix: (
      fileDiff: FileDiffMetadata,
      fileKey: string,
      collapsed: boolean,
    ) => ReactNode;
  }) => {
    state.lastCodeViewProps = props;
    const viewerRef = props.viewerRef;
    useEffect(() => {
      viewerRef?.(MOCK_CODE_VIEW_HANDLE);
      return () => viewerRef?.(null);
    }, [viewerRef]);
    return (
      <div data-code-view-key={props.codeViewKey}>
        {props.files.map((file) => (
          <div
            key={file.fileKey}
            data-file-path={file.filePath}
            data-collapsed={file.collapsed ? "true" : "false"}
          >
            {props.renderHeaderPrefix(file.fileDiff, file.fileKey, file.collapsed)}
            {props.renderHeaderFilenameSuffix(file.fileDiff)}
          </div>
        ))}
      </div>
    );
  },
}));

import DiffPanel, { DIFF_TOGGLE_COLLAPSE_ALL_EVENT } from "./DiffPanel";

const MULTI_FILE_PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,1 +1,2 @@",
  " export const a = 1;",
  "+export const b = 2;",
  "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
  "--- a/pnpm-lock.yaml",
  "+++ b/pnpm-lock.yaml",
  "@@ -1,1 +1,2 @@",
  " lockfileVersion: '9.0'",
  "+settings: {}",
].join("\n");

describe("DiffPanel ergonomics, auto-collapse, persistence, and error recovery", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    state.settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      diffFilesCollapsed: false,
      wordWrap: true,
      diffIgnoreWhitespace: true,
    };
    state.updateClientSettings.mockReset();
    state.openInPreferredEditor.mockReset();
    state.openDiffFilePrimaryAction.mockReset();
    state.refreshPreview.mockReset();
    state.scrollTo.mockReset();
    state.previewError = null;
    state.patch = MULTI_FILE_PATCH;
    state.lastCodeViewProps = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("auto-collapses lockfiles with an expandable badge, keeps codeViewKey stable across collapse-all, navigates files with ]f/[f, and exposes open-in-editor", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <DiffPanel composerDraftTarget={"draft-1" as DraftId} workspaceMutationId={null} />,
        );
      });

      const appRow = container.querySelector('[data-file-path="src/app.ts"]');
      const lockRow = container.querySelector('[data-file-path="pnpm-lock.yaml"]');
      expect(appRow?.getAttribute("data-collapsed")).toBe("false");
      expect(lockRow?.getAttribute("data-collapsed")).toBe("true");

      // Expandable badge expands the auto-collapsed lockfile.
      const expandLockfileButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Expand auto-collapsed diff for pnpm-lock.yaml"]',
      );
      expect(expandLockfileButton).not.toBeNull();
      expect(expandLockfileButton!.textContent).toContain("Lockfile");
      await act(async () => {
        expandLockfileButton!.click();
      });
      expect(
        container
          .querySelector('[data-file-path="pnpm-lock.yaml"]')
          ?.getAttribute("data-collapsed"),
      ).toBe("false");

      // Collapse-all must NOT change codeViewKey (preserving inline review drafts).
      const initialKey = state.lastCodeViewProps!.codeViewKey;
      await act(async () => {
        window.dispatchEvent(new Event(DIFF_TOGGLE_COLLAPSE_ALL_EVENT));
      });
      expect(state.lastCodeViewProps!.codeViewKey).toBe(initialKey);
      expect(
        container.querySelector('[data-file-path="src/app.ts"]')?.getAttribute("data-collapsed"),
      ).toBe("true");

      // Keyboard-accessible "Open in editor" button in header triggers openDiffFile.
      const openEditorButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open src/app.ts in editor"]',
      );
      expect(openEditorButton).not.toBeNull();
      await act(async () => {
        openEditorButton!.click();
      });
      expect(state.openDiffFilePrimaryAction).toHaveBeenCalledWith(
        expect.objectContaining({ filePath: "src/app.ts" }),
      );

      // Next / Prev file navigation buttons and ]f / [f chords unfold and reveal files.
      // Files are ordered alphabetically: pnpm-lock.yaml (0), src/app.ts (1).
      const diffBody = container.querySelector<HTMLDivElement>("[data-diff-panel-body]");
      expect(diffBody).not.toBeNull();
      await act(async () => {
        diffBody!.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
        diffBody!.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true }));
      });
      expect(state.lastCodeViewProps!.files.map((f) => [f.filePath, f.collapsed])).toEqual([
        ["pnpm-lock.yaml", false],
        ["src/app.ts", true],
      ]);

      const nextButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Next file (]f)"]',
      );
      expect(nextButton).not.toBeNull();
      await act(async () => {
        nextButton!.click();
      });
      expect(
        container.querySelector('[data-file-path="src/app.ts"]')?.getAttribute("data-collapsed"),
      ).toBe("false");

      // Prev file shortcut ([f) navigates back without error.
      await act(async () => {
        diffBody!.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
        diffBody!.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true }));
      });
      expect(
        container
          .querySelector('[data-file-path="pnpm-lock.yaml"]')
          ?.getAttribute("data-collapsed"),
      ).toBe("false");

      // Toggling wordWrap and diffIgnoreWhitespace persists to client settings.
      const wrapToggle = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Disable diff line wrapping"]',
      );
      expect(wrapToggle).not.toBeNull();
      await act(async () => {
        wrapToggle!.click();
      });
      expect(state.updateClientSettings).toHaveBeenCalledWith({ wordWrap: false });

      const wsToggle = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Show whitespace changes"]',
      );
      expect(wsToggle).not.toBeNull();
      await act(async () => {
        wsToggle!.click();
      });
      expect(state.updateClientSettings).toHaveBeenCalledWith({ diffIgnoreWhitespace: false });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders a role=alert banner with a working Retry button when patch loading fails", async () => {
    state.patch = undefined;
    state.previewError = "git diff failed: fatal error";

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <DiffPanel composerDraftTarget={"draft-1" as DraftId} workspaceMutationId={null} />,
        );
      });

      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert!.textContent).toContain("git diff failed: fatal error");
      // Never show contradictory empty-selection copy alongside an error alert.
      expect(container.textContent).not.toContain("No patch available for this selection.");

      const retryButton = alert!.querySelector<HTMLButtonElement>("button");
      expect(retryButton?.textContent).toContain("Retry");
      await act(async () => {
        retryButton!.click();
      });
      expect(state.refreshPreview).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("still shows role=alert error banner when a refresh fails while a stale patch is rendered", async () => {
    state.patch = MULTI_FILE_PATCH;
    state.previewError = "git diff refresh timed out";

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <DiffPanel composerDraftTarget={"draft-1" as DraftId} workspaceMutationId={null} />,
        );
      });
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert!.textContent).toContain("git diff refresh timed out");
      expect(container.querySelector('[data-file-path="src/app.ts"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("supports word-level intraline diffs, ]c/[c hunk navigation and ]f/[f from header toolbar, per-file Viewed toggle + progress, Copy Patch, and preserves auto-collapse for newly arrived lockfiles on refresh", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <DiffPanel composerDraftTarget={"draft-1" as DraftId} workspaceMutationId={null} />,
        );
      });

      // Word-level intraline diffs enabled by default.
      expect(
        (state.lastCodeViewProps as { options?: { lineDiffType?: string } } | null)?.options
          ?.lineDiffType,
      ).toBe("word");

      // Header shows initial viewed progress and file position.
      expect(container.querySelector("[data-diff-viewed-progress]")?.textContent).toBe(
        "0/2 viewed",
      );
      expect(container.querySelector("[data-diff-file-position]")?.textContent).toBe("0/2");

      // ]f chord dispatched from a header toolbar button works via outer DiffPanelShell onKeyDown.
      const nextFileButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Next file (]f)"]',
      )!;
      await act(async () => {
        nextFileButton.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
        nextFileButton.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true }));
      });
      expect(container.querySelector("[data-diff-file-position]")?.textContent).toBe("1/2");

      // ]c and [c hunk navigation chords scroll directly to hunk lines.
      state.scrollTo.mockClear();
      await act(async () => {
        nextFileButton.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
        nextFileButton.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
      });
      expect(state.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ type: "line", lineNumber: 1, side: "additions", align: "start" }),
      );
      const nextHunkButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Next hunk (]c)"]',
      )!;
      await act(async () => {
        nextHunkButton.click();
      });
      expect(state.scrollTo).toHaveBeenCalledTimes(2);

      // Copy Patch copies formatted unified diff for src/app.ts.
      const copyPatchButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy patch for src/app.ts"]',
      )!;
      await act(async () => {
        copyPatchButton.click();
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain("diff --git a/src/app.ts b/src/app.ts");
      expect(writeText.mock.calls[0]?.[0]).toContain("+export const b = 2;");

      // Per-file Viewed toggle increments progress and auto-collapses the file.
      const viewedButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Mark src/app.ts as viewed"]',
      )!;
      await act(async () => {
        viewedButton.click();
      });
      expect(container.querySelector("[data-diff-viewed-progress]")?.textContent).toBe(
        "1/2 viewed",
      );
      expect(
        container.querySelector('[data-file-path="src/app.ts"]')?.getAttribute("data-collapsed"),
      ).toBe("true");
      const expandViewedButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Expand viewed diff for src/app.ts"]',
      );
      expect(expandViewedButton).not.toBeNull();
      await act(async () => {
        expandViewedButton!.click();
      });
      expect(
        container.querySelector('[data-file-path="src/app.ts"]')?.getAttribute("data-collapsed"),
      ).toBe("false");

      // A newly arriving lockfile on refresh auto-collapses without clobbering existing user overrides.
      state.patch = [
        MULTI_FILE_PATCH,
        "diff --git a/yarn.lock b/yarn.lock",
        "--- a/yarn.lock",
        "+++ b/yarn.lock",
        "@@ -1,1 +1,2 @@",
        " # yarn lockfile v1",
        "+pkg@1.0.0:",
      ].join("\n");
      await act(async () => {
        root.render(
          <DiffPanel composerDraftTarget={"draft-1" as DraftId} workspaceMutationId="m-2" />,
        );
      });
      expect(
        container.querySelector('[data-file-path="yarn.lock"]')?.getAttribute("data-collapsed"),
      ).toBe("true");
      // Prior manual override (pnpm-lock.yaml expanded earlier) stays preserved!
      expect(
        container
          .querySelector('[data-file-path="pnpm-lock.yaml"]')
          ?.getAttribute("data-collapsed"),
      ).toBe("false");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
