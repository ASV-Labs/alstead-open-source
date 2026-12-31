import { EnvironmentId, ThreadId, type SavedAppRecord } from "@alstead/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { computeHtmlLineDiff, HtmlAppStudio, type AppStudioRpcClient } from "./HtmlAppStudio";

const { mockPostMessage, mockFrameWindow } = vi.hoisted(() => {
  const postMessage = vi.fn();
  return {
    mockPostMessage: postMessage,
    mockFrameWindow: { postMessage } as unknown as Window,
  };
});

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("~/hooks/useHtmlRenderTheme", () => ({
  useHtmlRenderTheme: () => ({
    appearance: "dark" as const,
    variables: {
      "--background": "#0a0a0a",
      "--foreground": "#f5f5f5",
      "--accent": "#346bf1",
    },
  }),
}));
vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: vi.fn() },
}));
vi.mock("./ReadOnlySourcePreview", () => ({
  default: ({ text }: { text: string }) => <pre data-testid="studio-code">{text}</pre>,
}));
vi.mock("./fileSurfaceChrome", () => ({
  FileSurfaceLoading: ({ className }: { className?: string }) => (
    <div className={className}>Loading</div>
  ),
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    Suspense: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});

describe("computeHtmlLineDiff", () => {
  it("computes added, removed, and unchanged context lines", () => {
    const diff = computeHtmlLineDiff("<h1>Old</h1>\n<p>Keep</p>", "<h1>New</h1>\n<p>Keep</p>");
    expect(diff.addedCount).toBe(1);
    expect(diff.removedCount).toBe(1);
    expect(diff.lines).toEqual([
      { kind: "removed", text: "<h1>Old</h1>" },
      { kind: "added", text: "<h1>New</h1>" },
      { kind: "context", text: "<p>Keep</p>" },
    ]);
  });
});

describe("HtmlAppStudio", () => {
  let renderer: ReactTestRenderer;
  const messageListeners: Array<(event: MessageEvent) => void> = [];
  const createObjectUrl = vi.fn(() => "blob:studio-test");
  const revokeObjectUrl = vi.fn();

  const makeMockRpc = (): AppStudioRpcClient => ({
    verifyAndPublish: vi.fn(async () => ({
      report: {
        verifiedAt: "2026-12-31T00:00:00.000Z",
        status: "passed" as const,
        passed: true,
        consoleErrorCount: 0,
        runtimeErrorCount: 0,
        messages: [],
        contentHeight: 320,
      },
    })),
    saveApp: vi.fn(async (input) => ({
      appId: input.appId ?? "app_1",
      threadId: input.threadId,
      title: input.title,
      currentVersion: 1,
      updatedAt: "2026-12-31T00:00:00.000Z",
      versions: [
        {
          appId: input.appId ?? "app_1",
          version: 1,
          title: input.title,
          html: input.html,
          createdAt: "2026-12-31T00:00:00.000Z",
          verification: input.verification ?? null,
          themeOverrides: input.themeOverrides,
          changeSummary: input.changeSummary,
        },
      ],
    })),
    listApps: vi.fn(async () => ({ apps: [] })),
    getApp: vi.fn(async () => {
      throw new Error("not found");
    }),
    updateAppText: vi.fn(async (input): Promise<SavedAppRecord> => ({
      appId: input.appId,
      title: "Demo App",
      currentVersion: 2,
      updatedAt: "2026-12-31T00:01:00.000Z",
      versions: [
        {
          appId: input.appId,
          version: 2,
          title: "Demo App",
          html: `<body><h1>${input.patches[0]?.newText ?? "New"}</h1></body>`,
          createdAt: "2026-12-31T00:01:00.000Z",
          verification: null,
          changeSummary: "Edited 1 text field(s)",
        },
        {
          appId: input.appId,
          version: 1,
          title: "Demo App",
          html: "<body><h1>Hello</h1></body>",
          createdAt: "2026-12-31T00:00:00.000Z",
          verification: null,
          changeSummary: "Initial save",
        },
      ],
    })),
    updateAppTheme: vi.fn(async (input): Promise<SavedAppRecord> => ({
      appId: input.appId,
      title: "Demo App",
      currentVersion: 2,
      updatedAt: "2026-12-31T00:01:00.000Z",
      versions: [
        {
          appId: input.appId,
          version: 2,
          title: "Demo App",
          html: "<body><h1>Hello</h1></body>",
          createdAt: "2026-12-31T00:01:00.000Z",
          verification: null,
          themeOverrides: input.themeOverrides,
          changeSummary: "Updated theme colors",
        },
        {
          appId: input.appId,
          version: 1,
          title: "Demo App",
          html: "<body><h1>Hello</h1></body>",
          createdAt: "2026-12-31T00:00:00.000Z",
          verification: null,
          changeSummary: "Initial save",
        },
      ],
    })),
    restoreVersion: vi.fn(async (input): Promise<SavedAppRecord> => ({
      appId: input.appId,
      title: "Demo App",
      currentVersion: 3,
      updatedAt: "2026-12-31T00:02:00.000Z",
      versions: [
        {
          appId: input.appId,
          version: 3,
          title: "Demo App",
          html: "<body><h1>Hello</h1></body>",
          createdAt: "2026-12-31T00:02:00.000Z",
          verification: null,
          changeSummary: `Restored from v${input.version}`,
        },
      ],
    })),
  });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockPostMessage.mockReset();
    messageListeners.length = 0;
    createObjectUrl.mockClear();
    revokeObjectUrl.mockClear();
    vi.stubGlobal("URL", {
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });
    vi.stubGlobal("window", {
      addEventListener: (type: string, cb: (event: MessageEvent) => void) => {
        if (type === "message") messageListeners.push(cb);
      },
      removeEventListener: (type: string, cb: (event: MessageEvent) => void) => {
        if (type !== "message") return;
        const idx = messageListeners.indexOf(cb);
        if (idx >= 0) messageListeners.splice(idx, 1);
      },
      open: vi.fn(),
    });
    vi.stubGlobal("document", {
      activeElement: null,
      createElement: () => ({
        href: "",
        download: "",
        click: vi.fn(),
      }),
    });
  });

  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount());
    vi.unstubAllGlobals();
  });

  const buttonByText = (label: string) =>
    renderer.root.find(
      (node) =>
        node.type === "button" &&
        node.children.some((child) => typeof child === "string" && child.includes(label)),
    );

  it("renders sandboxed Preview, Code, Changes, Save as App, Theme colors, Edit text, and History", async () => {
    const rpc = makeMockRpc();
    await act(async () => {
      renderer = create(
        <HtmlAppStudio
          environmentId={EnvironmentId.make("env-1")}
          threadId={ThreadId.make("thread-1")}
          title="Demo App"
          html="<body><h1>Hello</h1></body>"
          rpcClient={rpc}
        />,
        {
          createNodeMock: (element) => {
            if (element.type === "iframe") {
              return { contentWindow: mockFrameWindow };
            }
            return {};
          },
        },
      );
    });

    const iframe = renderer.root.findByType("iframe");
    expect(iframe.props.sandbox).toBe("allow-scripts allow-forms");

    // Save as App
    await act(async () => {
      buttonByText("Save as App").props.onClick();
    });
    expect(rpc.saveApp).toHaveBeenCalledTimes(1);

    // Edit text bridge
    await act(async () => {
      buttonByText("Edit text").props.onClick();
    });
    expect(mockPostMessage).toHaveBeenCalledWith(
      { jsonrpc: "2.0", method: "ui/edit-mode/toggle", params: { enabled: true } },
      "*",
    );

    await act(async () => {
      for (const listener of messageListeners) {
        listener({
          source: mockFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "ui/edit-mode/text-changed",
            params: { textPath: "0", newText: "Updated Title" },
          },
        } as MessageEvent);
      }
    });

    await act(async () => {
      buttonByText("Save text edits").props.onClick();
    });
    expect(rpc.updateAppText).toHaveBeenCalledWith({
      appId: "app_1",
      patches: [{ textPath: "0", newText: "Updated Title" }],
    });

    // Changes tab shows diff between v1 and v2
    await act(async () => {
      buttonByText("Changes").props.onClick();
    });
    const diffContainer = renderer.root.findByProps({ "data-testid": "html-app-diff" });
    expect(JSON.stringify(renderer.toJSON())).toContain("Updated Title");
    expect(diffContainer).toBeDefined();

    // Code tab
    await act(async () => {
      buttonByText("Code").props.onClick();
    });
    const codeNode = renderer.root.findByProps({ "data-testid": "studio-code" });
    expect(codeNode.children.join("")).toContain("Updated Title");

    // Restore v1 from History switcher
    const select = renderer.root.findByProps({ "aria-label": "History" });
    await act(async () => {
      select.props.onChange({ target: { value: "1" } });
    });
    expect(rpc.restoreVersion).toHaveBeenCalledWith({ appId: "app_1", version: 1 });

    // Theme colors
    await act(async () => {
      buttonByText("Theme colors").props.onClick();
    });
    await act(async () => {
      buttonByText("Emerald").props.onClick();
    });
    await act(async () => {
      buttonByText("Apply theme").props.onClick();
    });
    expect(rpc.updateAppTheme).toHaveBeenCalledWith({
      appId: "app_1",
      themeOverrides: { "--accent": "#10b981", "--primary": "#059669", "--ring": "#10b981" },
    });

    // Export (.html)
    await act(async () => {
      buttonByText("Export (.html)").props.onClick();
    });
    expect(createObjectUrl).toHaveBeenCalled();
  });

  it("shows 1-click Auto-fix with agent when verification reports errors", async () => {
    const rpc = makeMockRpc();
    vi.mocked(rpc.verifyAndPublish).mockResolvedValue({
      report: {
        verifiedAt: "2026-12-31T00:00:00.000Z",
        status: "failed",
        passed: false,
        consoleErrorCount: 1,
        runtimeErrorCount: 0,
        messages: [{ level: "error", text: "Uncaught ReferenceError: foo is not defined" }],
        contentHeight: 240,
      },
      selfHealPrompt: "Fix ReferenceError: foo is not defined",
    });
    const onAutoFixWithAgent = vi.fn();

    await act(async () => {
      renderer = create(
        <HtmlAppStudio
          environmentId={EnvironmentId.make("env-1")}
          threadId={ThreadId.make("thread-1")}
          title="Broken App"
          html="<body><script>foo()</script></body>"
          initialVerification={{
            verifiedAt: "2026-12-31T00:00:00.000Z",
            status: "failed",
            passed: false,
            consoleErrorCount: 1,
            runtimeErrorCount: 0,
            messages: [{ level: "error", text: "Uncaught ReferenceError: foo is not defined" }],
            contentHeight: 240,
          }}
          rpcClient={rpc}
          onAutoFixWithAgent={onAutoFixWithAgent}
        />,
      );
    });

    const badge = renderer.root.find(
      (node) => node.type === "span" && node.props["data-studio-verification"] === "failed",
    );
    expect(badge.children.join("")).toContain("1 browser error");

    await act(async () => {
      buttonByText("Auto-fix with agent").props.onClick();
    });
    expect(onAutoFixWithAgent).toHaveBeenCalledWith("Fix ReferenceError: foo is not defined");
  });
});
