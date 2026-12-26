// @vitest-environment jsdom

import type { AnnotationSide, CodeViewDiffItem, FileDiffMetadata } from "@pierre/diffs";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DraftId } from "~/composerDraftStore";

const captured = vi.hoisted(() => ({
  renderCount: 0,
  propsHistory: [] as Array<{
    items: ReadonlyArray<CodeViewDiffItem<unknown>>;
    options: Record<string, unknown>;
    renderAnnotation: (annotation: unknown) => ReactNode;
    renderHeaderPrefix: (item: unknown) => ReactNode;
    renderHeaderFilenameSuffix: (item: unknown) => ReactNode;
    renderGutterUtility?: (
      getHoveredLine: () => { lineNumber: number; side?: AnnotationSide } | undefined,
      item: CodeViewDiffItem<unknown>,
    ) => ReactNode;
  }>,
}));

vi.mock("./StyledDiffCodeView", () => ({
  StyledDiffCodeView: (props: {
    items: ReadonlyArray<CodeViewDiffItem<unknown>>;
    options: Record<string, unknown>;
    renderAnnotation: (annotation: unknown) => ReactNode;
    renderHeaderPrefix: (item: unknown) => ReactNode;
    renderHeaderFilenameSuffix: (item: unknown) => ReactNode;
    renderGutterUtility?: (
      getHoveredLine: () => { lineNumber: number; side?: AnnotationSide } | undefined,
      item: CodeViewDiffItem<unknown>,
    ) => ReactNode;
  }) => {
    captured.renderCount += 1;
    captured.propsHistory.push({
      items: props.items,
      options: props.options,
      renderAnnotation: props.renderAnnotation,
      renderHeaderPrefix: props.renderHeaderPrefix,
      renderHeaderFilenameSuffix: props.renderHeaderFilenameSuffix,
      ...(props.renderGutterUtility ? { renderGutterUtility: props.renderGutterUtility } : {}),
    });
    return (
      <div data-mock-code-view>
        {props.items.map((item) =>
          item.collapsed ? null : (
            <div key={item.id} data-item-id={item.id}>
              {props.renderGutterUtility ? (
                <div data-gutter-utility-slot="">
                  {props.renderGutterUtility(() => ({ lineNumber: 1, side: "additions" }), item)}
                </div>
              ) : null}
              {(item.annotations ?? []).map((annotation, index) => (
                <div key={index}>{props.renderAnnotation(annotation)}</div>
              ))}
            </div>
          ),
        )}
      </div>
    );
  },
}));

import { AnnotatableCodeView } from "./AnnotatableCodeView";

const SAMPLE_FILE_DIFF: FileDiffMetadata = {
  name: "src/app.ts",
  prevName: "src/app.ts",
  type: "change",
  hunks: [
    {
      collapsedBefore: 0,
      additionStart: 1,
      additionCount: 1,
      additionLines: 1,
      additionLineIndex: 0,
      deletionStart: 1,
      deletionCount: 1,
      deletionLines: 1,
      deletionLineIndex: 0,
      hunkContent: [
        {
          type: "change",
          deletions: 1,
          deletionLineIndex: 0,
          additions: 1,
          additionLineIndex: 0,
        },
      ],
      hunkSpecs: "@@ -1,1 +1,1 @@",
      splitLineStart: 0,
      splitLineCount: 1,
      unifiedLineStart: 0,
      unifiedLineCount: 1,
      noEOFCRDeletions: false,
      noEOFCRAdditions: false,
    },
  ],
  splitLineCount: 1,
  unifiedLineCount: 1,
  additionLines: ["const a = 2;\n"],
  deletionLines: ["const a = 1;\n"],
  isPartial: false,
};

describe("AnnotatableCodeView draft stability", () => {
  it("keeps StyledDiffCodeView options and callbacks stable while typing and preserves draft text across collapse/expand", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    captured.renderCount = 0;
    captured.propsHistory.length = 0;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    const stableOptions = {
      diffStyle: "unified" as const,
      lineDiffType: "none" as const,
      overflow: "wrap" as const,
      theme: "pierre-dark" as const,
      themeType: "dark" as const,
    };
    const renderHeaderFilenameSuffix = () => null;
    const renderHeaderPrefix = () => null;
    const onRevealSearchMatch = () => {};

    const renderView = (collapsed: boolean) => (
      <AnnotatableCodeView
        codeViewKey="scope-1"
        files={[
          {
            fileDiff: SAMPLE_FILE_DIFF,
            filePath: "src/app.ts",
            fileKey: "file-1",
            fileVersion: 1,
            collapsed,
          },
        ]}
        sectionId="branch"
        sectionTitle="Changes"
        composerDraftTarget={"draft-1" as DraftId}
        options={stableOptions}
        renderHeaderFilenameSuffix={renderHeaderFilenameSuffix}
        renderHeaderPrefix={renderHeaderPrefix}
        onRevealSearchMatch={onRevealSearchMatch}
      />
    );

    try {
      await act(async () => {
        root.render(renderView(false));
      });

      const initialProps = captured.propsHistory.at(-1)!;
      // @pierre/diffs throws if both onGutterUtilityClick and renderGutterUtility are passed.
      expect(initialProps.options.onGutterUtilityClick).toBeUndefined();
      expect(initialProps.renderGutterUtility).toBeTypeOf("function");

      const addCommentButton = container.querySelector<HTMLButtonElement>(
        "button[data-utility-button]",
      );
      expect(addCommentButton).not.toBeNull();
      expect(addCommentButton?.getAttribute("aria-label")).toBe("Add review comment");

      await act(async () => {
        addCommentButton!.click();
      });

      const propsAfterOpen = captured.propsHistory.at(-1)!;
      const renderCountAfterOpen = captured.renderCount;
      const textarea = container.querySelector("textarea");
      expect(textarea).not.toBeNull();

      // Simulate typing multiple characters into the inline comment draft.
      const nativeValueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      for (const nextValue of ["N", "Ni", "Nice", "Nice refactor!"]) {
        await act(async () => {
          nativeValueSetter.call(textarea, nextValue);
          textarea!.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }

      expect(textarea!.value).toBe("Nice refactor!");
      // Typing MUST NOT re-render StyledDiffCodeView or recreate its options/callbacks.
      expect(captured.renderCount).toBe(renderCountAfterOpen);
      expect(captured.propsHistory.at(-1)!.options).toBe(propsAfterOpen.options);
      expect(captured.propsHistory.at(-1)!.renderAnnotation).toBe(propsAfterOpen.renderAnnotation);

      // Folding the file must clear annotations passed to Pierre so collapsed files
      // do not leave "Delete comment" buttons in the accessibility tree, while
      // unfolding restores the unsaved inline comment draft.
      await act(async () => {
        root.render(renderView(true));
      });
      expect(captured.propsHistory.at(-1)!.items[0]?.annotations).toEqual([]);
      expect(container.querySelector("textarea")).toBeNull();

      await act(async () => {
        root.render(renderView(false));
      });
      const restoredTextarea = container.querySelector("textarea");
      expect(restoredTextarea).not.toBeNull();
      expect(restoredTextarea!.value).toBe("Nice refactor!");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("clears a stale comment draft when its file is removed on refresh so commenting is never locked out", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    captured.renderCount = 0;
    captured.propsHistory.length = 0;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    const stableOptions = {
      diffStyle: "unified" as const,
      lineDiffType: "word" as const,
      overflow: "wrap" as const,
      theme: "pierre-dark" as const,
      themeType: "dark" as const,
    };
    const renderHeaderFilenameSuffix = () => null;
    const renderHeaderPrefix = () => null;
    const onRevealSearchMatch = () => {};

    const secondFile: FileDiffMetadata = {
      ...SAMPLE_FILE_DIFF,
      name: "src/other.ts",
      prevName: "src/other.ts",
    };

    try {
      await act(async () => {
        root.render(
          <AnnotatableCodeView
            codeViewKey="scope-1"
            files={[
              {
                fileDiff: SAMPLE_FILE_DIFF,
                filePath: "src/app.ts",
                fileKey: "file-1",
                fileVersion: 1,
                collapsed: false,
              },
              {
                fileDiff: secondFile,
                filePath: "src/other.ts",
                fileKey: "file-2",
                fileVersion: 1,
                collapsed: false,
              },
            ]}
            sectionId="branch"
            sectionTitle="Changes"
            composerDraftTarget={"draft-1" as DraftId}
            options={stableOptions}
            renderHeaderFilenameSuffix={renderHeaderFilenameSuffix}
            renderHeaderPrefix={renderHeaderPrefix}
            onRevealSearchMatch={onRevealSearchMatch}
          />,
        );
      });

      const initialProps = captured.propsHistory.at(-1)!;
      expect(initialProps.options.onGutterUtilityClick).toBeUndefined();
      const firstFileAddButton = container.querySelector<HTMLButtonElement>(
        '[data-item-id="file-1"] button[data-utility-button]',
      );
      expect(firstFileAddButton).not.toBeNull();

      // Open a draft comment on file-1 -> gutter utility disables while draft is open.
      await act(async () => {
        firstFileAddButton!.click();
      });
      expect(captured.propsHistory.at(-1)!.options.enableGutterUtility).toBe(false);
      expect(captured.propsHistory.at(-1)!.options.enableLineSelection).toBe(false);

      // Remove file-1 (e.g. reverted) -> stale draft clears automatically and commenting unlocks!
      await act(async () => {
        root.render(
          <AnnotatableCodeView
            codeViewKey="scope-1"
            files={[
              {
                fileDiff: secondFile,
                filePath: "src/other.ts",
                fileKey: "file-2",
                fileVersion: 1,
                collapsed: false,
              },
            ]}
            sectionId="branch"
            sectionTitle="Changes"
            composerDraftTarget={"draft-1" as DraftId}
            options={stableOptions}
            renderHeaderFilenameSuffix={renderHeaderFilenameSuffix}
            renderHeaderPrefix={renderHeaderPrefix}
            onRevealSearchMatch={onRevealSearchMatch}
          />,
        );
      });
      expect(captured.propsHistory.at(-1)!.options.enableGutterUtility).toBe(true);
      expect(captured.propsHistory.at(-1)!.options.enableLineSelection).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
