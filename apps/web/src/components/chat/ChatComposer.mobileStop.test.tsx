// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CollapsedMobilePrimaryActionButton } from "./ChatComposer";

describe("CollapsedMobilePrimaryActionButton (P1-7b)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders a touch-friendly red Stop generation button wired to onInterrupt when running with no draft", async () => {
    const onInterrupt = vi.fn();
    const onSubmit = vi.fn();
    const onResume = vi.fn();
    const onExpand = vi.fn();

    await act(async () => {
      root.render(
        <CollapsedMobilePrimaryActionButton
          canInterrupt={true}
          hasSendableContent={false}
          canOperateThread={true}
          showResumeAction={false}
          disabled={true}
          label="Send message"
          needsCompactionExpand={false}
          onInterrupt={onInterrupt}
          onResume={onResume}
          onExpand={onExpand}
          onSubmit={onSubmit}
        />,
      );
    });

    const stopButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop generation"]',
    );
    expect(stopButton).not.toBeNull();
    expect(stopButton?.disabled).toBe(false);
    expect(stopButton?.className).toContain("bg-destructive");
    expect(stopButton?.className).toContain("size-9");

    await act(async () => {
      stopButton?.click();
    });

    expect(onInterrupt).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
    expect(onExpand).not.toHaveBeenCalled();
  });

  it("disables Stop generation when thread cannot be operated", async () => {
    const onInterrupt = vi.fn();

    await act(async () => {
      root.render(
        <CollapsedMobilePrimaryActionButton
          canInterrupt={true}
          hasSendableContent={false}
          canOperateThread={false}
          showResumeAction={false}
          disabled={true}
          label="Send message"
          needsCompactionExpand={false}
          onInterrupt={onInterrupt}
          onResume={vi.fn()}
          onExpand={vi.fn()}
          onSubmit={vi.fn()}
        />,
      );
    });

    const stopButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop generation"]',
    );
    expect(stopButton?.disabled).toBe(true);
    await act(async () => {
      stopButton?.click();
    });
    expect(onInterrupt).not.toHaveBeenCalled();
  });

  it("renders Send message instead of Stop generation when idle or when sendable content is present", async () => {
    await act(async () => {
      root.render(
        <CollapsedMobilePrimaryActionButton
          canInterrupt={false}
          hasSendableContent={false}
          canOperateThread={true}
          showResumeAction={false}
          disabled={true}
          label="Send message"
          needsCompactionExpand={false}
          onInterrupt={vi.fn()}
          onResume={vi.fn()}
          onExpand={vi.fn()}
          onSubmit={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('button[aria-label="Stop generation"]')).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled,
    ).toBe(true);

    await act(async () => {
      root.render(
        <CollapsedMobilePrimaryActionButton
          canInterrupt={true}
          hasSendableContent={true}
          canOperateThread={true}
          showResumeAction={false}
          disabled={true}
          label="Send message"
          needsCompactionExpand={false}
          onInterrupt={vi.fn()}
          onResume={vi.fn()}
          onExpand={vi.fn()}
          onSubmit={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('button[aria-label="Stop generation"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Send message"]')).not.toBeNull();
  });
});
