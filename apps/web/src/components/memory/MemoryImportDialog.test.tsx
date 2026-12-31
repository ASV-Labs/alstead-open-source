// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  MemoryHubCommitImportInput,
  MemoryHubCommitImportResult,
  MemoryHubPreviewImportInput,
  MemoryImportPreview,
} from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MemoryImportDialog } from "./MemoryImportDialog";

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

function setTextareaValue(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("MemoryImportDialog", () => {
  it("previews candidates and commits only approved checked items", async () => {
    const previewResponse: MemoryImportPreview = {
      importId: "imp_123",
      format: "claude",
      conversationCount: 2,
      candidates: [
        {
          tempId: "c1",
          category: "identity",
          title: "Systems engineer",
          content: "Builds local-first tools.",
          rationale: "From Claude history",
        },
        {
          tempId: "c2",
          category: "preferences",
          title: "Terse diffs",
          content: "Keep responses concise.",
          rationale: "From Claude history",
        },
      ],
    };

    const onPreview = vi.fn<(input: MemoryHubPreviewImportInput) => Promise<MemoryImportPreview>>(
      async () => previewResponse,
    );
    const onCommit = vi.fn<
      (input: MemoryHubCommitImportInput) => Promise<MemoryHubCommitImportResult>
    >(async () => ({ importedCount: 1, items: [] }));
    const onOpenChange = vi.fn();

    act(() => {
      root.render(
        <MemoryImportDialog
          open={true}
          onOpenChange={onOpenChange}
          onPreview={onPreview}
          onCommit={onCommit}
        />,
      );
    });

    const claudeTab = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claude",
    );
    act(() => {
      claudeTab?.click();
    });

    const textarea = document.body.querySelector("textarea")!;
    act(() => {
      setTextareaValue(textarea, '[{"name":"Chat","chat_messages":[]}]');
    });

    const previewBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Preview memories",
    );
    await act(async () => {
      previewBtn?.click();
    });

    expect(onPreview).toHaveBeenCalledWith({
      format: "claude",
      rawContent: '[{"name":"Chat","chat_messages":[]}]',
    });
    expect(document.body.textContent).toContain("Found 2 candidate memories from 2 conversations");

    // Uncheck the first candidate before committing
    const checkboxes = Array.from(
      document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(2);
    act(() => {
      checkboxes[0]?.click();
    });

    const approveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Approve 1 memory"),
    );
    await act(async () => {
      approveBtn?.click();
    });

    expect(onCommit).toHaveBeenCalledWith({
      importId: "imp_123",
      format: "claude",
      accepted: [
        {
          tempId: "c2",
          category: "preferences",
          title: "Terse diffs",
          content: "Keep responses concise.",
        },
      ],
    });
  });
});
