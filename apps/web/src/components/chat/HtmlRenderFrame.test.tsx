import { EnvironmentId } from "@alstead/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { HtmlRenderFrame } from "./HtmlRenderFrame";

const { mockPostMessage, mockFrameWindow } = vi.hoisted(() => {
  const postMessage = vi.fn();
  return {
    mockPostMessage: postMessage,
    mockFrameWindow: { postMessage } as unknown as Window,
  };
});

vi.mock("~/assets/assetUrls", () => ({
  useAssetUrlState: () => ({
    _tag: "Success" as const,
    url: "https://environment.test/render.html",
    expiresAt: Date.now() + 60 * 60_000,
  }),
  useAssetUrlRefresh: () => async () => "https://environment.test/render.html",
}));
vi.mock("~/lib/observeResize", () => ({
  observeResize: () => () => undefined,
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipPopup: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: ReactNode }) => <>{render}</>,
}));
vi.mock("../files/BrowserDocumentFrame", () => ({
  HtmlRenderDocument: ({ title, src }: { title: string; src: string }) => (
    <iframe title={title} src={src} sandbox="allow-scripts allow-forms" />
  ),
}));

describe("HtmlRenderFrame", () => {
  let renderer: ReactTestRenderer;
  const messageListeners: Array<(event: MessageEvent) => void> = [];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockPostMessage.mockReset();
    messageListeners.length = 0;
    vi.stubGlobal("window", {
      addEventListener: (type: string, cb: (event: MessageEvent) => void) => {
        if (type === "message") messageListeners.push(cb);
      },
      removeEventListener: (type: string, cb: (event: MessageEvent) => void) => {
        if (type !== "message") return;
        const idx = messageListeners.indexOf(cb);
        if (idx >= 0) messageListeners.splice(idx, 1);
      },
    });
  });

  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount());
    vi.unstubAllGlobals();
  });

  it.each([
    {
      status: "passed" as const,
      passed: true,
      consoleErrorCount: 0,
      runtimeErrorCount: 0,
      expected: "Tested in browser · 0 errors",
    },
    {
      status: "unverified_browser_not_installed" as const,
      passed: true,
      consoleErrorCount: 0,
      runtimeErrorCount: 0,
      expected: "Browser unverified",
    },
    {
      status: "failed" as const,
      passed: false,
      consoleErrorCount: 1,
      runtimeErrorCount: 2,
      expected: "3 browser errors",
    },
  ])("renders verification badge for $status", async (testCase) => {
    await act(async () => {
      renderer = create(
        <HtmlRenderFrame
          environmentId={EnvironmentId.make("env-1")}
          htmlRender={{
            attachmentId: "att-1",
            title: "Chart",
            height: 300,
            verification: {
              verifiedAt: "2026-12-31T00:00:00.000Z",
              status: testCase.status,
              passed: testCase.passed,
              consoleErrorCount: testCase.consoleErrorCount,
              runtimeErrorCount: testCase.runtimeErrorCount,
              messages: [],
              contentHeight: 300,
            },
          }}
          onOpen={vi.fn()}
        />,
      );
    });

    const badge = renderer.root.find(
      (node) => node.type === "span" && node.props["data-verification-status"] === testCase.status,
    );
    expect(badge.children.join("")).toContain(testCase.expected);
  });

  it("posts ui/edit-mode/toggle and accepts ui/edit-mode/text-changed only from frame.contentWindow", async () => {
    const onTextChanged = vi.fn();
    const fakeFrame = {
      contentWindow: mockFrameWindow,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    await act(async () => {
      renderer = create(
        <HtmlRenderFrame
          environmentId={EnvironmentId.make("env-1")}
          htmlRender={{
            attachmentId: "att-2",
            title: "Editable App",
            height: 320,
          }}
          onOpen={vi.fn()}
          editMode
          onTextChanged={onTextChanged}
        />,
        {
          createNodeMock: (element) => {
            if (element.type === "div") {
              return {
                clientWidth: 728,
                querySelector: (sel: string) => (sel === "iframe" ? fakeFrame : null),
              };
            }
            return {};
          },
        },
      );
    });

    expect(mockPostMessage).toHaveBeenCalledWith(
      {
        jsonrpc: "2.0",
        method: "ui/edit-mode/toggle",
        params: { enabled: true },
      },
      "*",
    );

    // Spoofed message from a different source must be ignored.
    const spoofedSource = {} as Window;
    for (const listener of messageListeners) {
      listener({
        source: spoofedSource,
        data: {
          jsonrpc: "2.0",
          method: "ui/edit-mode/text-changed",
          params: { textPath: "0", newText: "Evil" },
        },
      } as MessageEvent);
    }
    expect(onTextChanged).not.toHaveBeenCalled();

    // Legitimate message from frame.contentWindow must be accepted.
    for (const listener of messageListeners) {
      listener({
        source: mockFrameWindow,
        data: {
          jsonrpc: "2.0",
          method: "ui/edit-mode/text-changed",
          params: { textPath: "0", newText: "Updated Heading" },
        },
      } as MessageEvent);
    }
    expect(onTextChanged).toHaveBeenCalledExactlyOnceWith({
      textPath: "0",
      newText: "Updated Heading",
    });
  });
});
