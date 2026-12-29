import {
  AuthTerminalOperateScope,
  EnvironmentId,
  ThreadId,
  type AuthEnvironmentScope,
} from "@alstead/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@alstead/contracts/settings";
import {
  applyTerminalAttachStreamEvent,
  nextTerminalAttachSeedState,
} from "@alstead/client-runtime/state/terminal";
import { AsyncResult } from "effect/reactivity";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type {
  GhosttyTerminalSurface,
  GhosttyTerminalSurfaceOptions,
} from "~/terminal/ghostty/surface";

const state = vi.hoisted(() => ({
  allowed: true,
  listeners: new Set<() => void>(),
  resize: vi.fn(),
  otherCommand: vi.fn(),
  createSurface:
    vi.fn<
      (
        mount: HTMLElement,
        options: GhosttyTerminalSurfaceOptions,
      ) => Promise<GhosttyTerminalSurface>
    >(),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select(DEFAULT_CLIENT_SETTINGS),
}));
vi.mock("../editorPreferences", () => ({ useOpenInPreferredEditor: () => state.otherCommand }));
vi.mock("../localApi", () => ({ readLocalApi: () => null }));
vi.mock("../state/server", () => ({
  serverEnvironment: { configValueAtom: () => "config" },
}));
vi.mock("../state/preview", () => ({ previewEnvironment: { open: "open" } }));
vi.mock("../state/terminal", () => ({ terminalEnvironment: { resize: "resize", write: "write" } }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "resize" ? state.resize : state.otherCommand),
}));
vi.mock("../state/terminalSessions", () => ({
  useAttachedTerminalSession: () => session,
}));
vi.mock("~/terminal/ghostty/surface", () => ({
  GhosttyTerminalSurface: { create: state.createSurface },
}));
vi.mock("../state/session", async () => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    id !== null &&
    (scope !== AuthTerminalOperateScope || id !== threadRef.environmentId || state.allowed);
  return {
    readEnvironmentScope,
    useEnvironmentScope: (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(id, scope),
      ),
  };
});

import ThreadTerminalDrawer, { TerminalViewport } from "./ThreadTerminalDrawer";

const threadRef = {
  environmentId: EnvironmentId.make("secondary-terminal"),
  threadId: ThreadId.make("thread"),
};
const session = { ...nextTerminalAttachSeedState(), status: "running" as const, version: 1 };
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  state.allowed = true;
  state.listeners.clear();
  state.resize.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.otherCommand.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  // A surface can report its initial grid while asynchronous WASM setup is
  // pending. Keep that unrelated setup pending while exercising its callback.
  state.createSurface.mockReset().mockReturnValue(new Promise(() => undefined));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", {
    body: {},
    documentElement: { classList: { contains: () => false } },
    querySelector: () => null,
    createElement: () => ({ getContext: () => null }),
  });
  vi.stubGlobal("getComputedStyle", () => ({
    colorScheme: "light",
    backgroundColor: "",
    color: "",
    getPropertyValue: () => "",
  }));
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

it("rechecks the target terminal grant when a retained surface callback reports a resize", async () => {
  await act(async () => {
    renderer = create(
      <TerminalViewport
        advancedTypography={false}
        threadRef={threadRef}
        threadId={threadRef.threadId}
        terminalId="terminal-1"
        terminalLabel="Terminal 1"
        cwd="/repo"
        onSessionExited={state.otherCommand}
        focusRequestId={0}
        autoFocus={false}
        visible={true}
        resizeEpoch={0}
        drawerHeight={200}
        keybindings={[]}
      />,
      { createNodeMock: () => ({ closest: () => null, contains: () => false }) },
    );
  });
  expect(state.createSurface).toHaveBeenCalledOnce();
  const onResize = state.createSurface.mock.calls[0]![1].onResize;
  if (!onResize) throw new Error("The terminal did not register its resize callback.");

  onResize(80, 24);
  expect(state.resize).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, terminalId: "terminal-1", cols: 80, rows: 24 },
  });

  // The connection updates before React commits its external-store update.
  // Other environments retain access; only this terminal's target is revoked.
  state.allowed = false;
  onResize(120, 40);
  expect(state.resize).toHaveBeenCalledTimes(1);

  state.allowed = true;
  onResize(100, 30);
  expect(state.resize).toHaveBeenCalledTimes(2);
  expect(state.resize).toHaveBeenLastCalledWith({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, terminalId: "terminal-1", cols: 100, rows: 30 },
  });
});

it("renders an accessible alert fallback with in-place Retry on WASM init or runtime crash", async () => {
  state.createSurface
    .mockRejectedValueOnce(new Error("WebAssembly.instantiate failed"))
    .mockReturnValueOnce(new Promise(() => undefined));

  await act(async () => {
    renderer = create(
      <TerminalViewport
        advancedTypography={false}
        threadRef={threadRef}
        threadId={threadRef.threadId}
        terminalId="terminal-1"
        terminalLabel="Terminal 1"
        cwd="/repo"
        onSessionExited={state.otherCommand}
        focusRequestId={0}
        autoFocus={false}
        visible={true}
        resizeEpoch={0}
        drawerHeight={200}
        keybindings={[]}
      />,
      { createNodeMock: () => ({ closest: () => null, contains: () => false, isConnected: true }) },
    );
  });

  const alertNode = renderer!.root.find((node) => node.props.role === "alert");
  expect(alertNode.findByType("p").children.join("")).toContain("WebAssembly.instantiate failed");
  const retryButton = alertNode.findByType("button");
  expect(retryButton.children).toContain("Retry");

  await act(async () => {
    retryButton.props.onClick();
  });
  expect(state.createSurface).toHaveBeenCalledTimes(2);
  expect(renderer!.root.findAll((node) => node.props.role === "alert")).toHaveLength(0);

  // Runtime trap via onFatalError also presents the alert fallback and retries cleanly.
  const onFatalError = state.createSurface.mock.calls[1]![1].onFatalError;
  expect(onFatalError).toBeTypeOf("function");
  await act(async () => {
    onFatalError?.(new WebAssembly.RuntimeError("unreachable"));
  });
  const runtimeAlert = renderer!.root.find((node) => node.props.role === "alert");
  expect(runtimeAlert.findByType("p").children.join("")).toContain("unreachable");
});

it("previews hovered OSC 8 targets and blocks dangerous schemes from opening in editor", async () => {
  await act(async () => {
    renderer = create(
      <TerminalViewport
        advancedTypography={false}
        threadRef={threadRef}
        threadId={threadRef.threadId}
        terminalId="terminal-1"
        terminalLabel="Terminal 1"
        cwd="/repo"
        onSessionExited={state.otherCommand}
        focusRequestId={0}
        autoFocus={false}
        visible={true}
        resizeEpoch={0}
        drawerHeight={200}
        keybindings={[]}
      />,
      { createNodeMock: () => ({ closest: () => null, contains: () => false, isConnected: true }) },
    );
  });

  const options = state.createSurface.mock.calls[0]![1];
  expect(options.canActivateLink?.("javascript:alert(1)")).toBe(false);
  expect(options.canActivateLink?.("file://evil-host/share/pwn.sh")).toBe(false);
  expect(options.canActivateLink?.("vscode:file/etc/passwd")).toBe(false);
  expect(options.canActivateLink?.("https://evil.test/login")).toBe(true);
  expect(options.canActivateLink?.("file:///Users/dev/app.ts#L10")).toBe(true);

  options.onLinkActivate("javascript:alert(1)", {} as MouseEvent);
  options.onLinkActivate("vscode:file/etc/passwd", {} as MouseEvent);
  options.onLinkActivate("file://evil-host/share/pwn.sh", {} as MouseEvent);
  expect(state.otherCommand).not.toHaveBeenCalled();

  await act(async () => {
    options.onHoverLinkChange?.({
      text: "https://evil.test/login",
      target: "https://evil.test/login",
      isExplicitHyperlink: true,
    });
  });
  const preview = renderer!.root.find(
    (node) => node.props["data-terminal-hyperlink-preview"] !== undefined,
  );
  expect(preview.props["aria-live"]).toBeUndefined();
  expect(preview.findByType("span").children.join("")).toContain("https://evil.test/login");

  await act(async () => {
    options.onHoverLinkChange?.(null);
  });
  expect(
    renderer!.root.findAll((node) => node.props["data-terminal-hyperlink-preview"] !== undefined),
  ).toHaveLength(0);
});

it("exposes an accessible keyboard-resizable separator for the terminal drawer", async () => {
  vi.stubGlobal("window", {
    innerHeight: 900,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    localStorage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  });
  const onHeightChange = vi.fn();

  await act(async () => {
    renderer = create(
      <ThreadTerminalDrawer
        threadRef={threadRef}
        threadId={threadRef.threadId}
        cwd="/repo"
        height={240}
        terminalIds={[]}
        activeTerminalId=""
        terminalGroups={[]}
        activeTerminalGroupId=""
        focusRequestId={0}
        onSplitTerminal={vi.fn()}
        onSplitTerminalVertical={vi.fn()}
        onNewTerminal={vi.fn()}
        onActiveTerminalChange={vi.fn()}
        onCloseTerminal={vi.fn()}
        onHeightChange={onHeightChange}
        onAddTerminalContext={vi.fn()}
        keybindings={[]}
      />,
    );
  });

  const separator = renderer!.root.find((node) => node.props.role === "separator");
  expect(separator.props["aria-orientation"]).toBe("horizontal");
  expect(separator.props["aria-label"]).toBe("Resize terminal drawer");
  expect(separator.props.tabIndex).toBe(0);

  const preventDefault = vi.fn();
  await act(async () => {
    separator.props.onKeyDown({ key: "ArrowUp", shiftKey: false, preventDefault });
  });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(onHeightChange).toHaveBeenLastCalledWith(264);

  await act(async () => {
    separator.props.onKeyDown({ key: "ArrowDown", shiftKey: false, preventDefault });
  });
  expect(onHeightChange).toHaveBeenLastCalledWith(240);
});

it("replays the full buffered terminal output on Retry after a runtime WASM crash", async () => {
  const firstResetAndWrite = vi.fn();
  const secondResetAndWrite = vi.fn();
  const makeFakeSurface = (resetAndWrite: ReturnType<typeof vi.fn>) =>
    ({
      input: { readOnly: false },
      setVisible: vi.fn(),
      setTheme: vi.fn(),
      setFont: vi.fn(),
      write: vi.fn(),
      resetAndWrite,
      clearSelection: vi.fn(),
      hasSelection: () => false,
      isAtBottom: () => true,
      isDisposed: () => false,
      fit: vi.fn(),
      scrollToBottom: vi.fn(),
      focus: vi.fn(),
      dispose: vi.fn(),
      refreshLinkActivation: vi.fn(),
      resendSize: vi.fn(),
    }) as unknown as GhosttyTerminalSurface;

  // Populate session output buffer before initial mount using the real attach snapshot state.
  const seeded = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
    type: "snapshot",
    snapshot: {
      threadId: threadRef.threadId,
      terminalId: "terminal-1",
      cwd: "/repo",
      worktreePath: null,
      status: "running",
      pid: 123,
      history: "initial-line\r\nsecond-line\r\n",
      exitCode: null,
      exitSignal: null,
      label: "Terminal 1",
      updatedAt: "2026-09-05T00:00:00.000Z",
    },
  });
  session.output = seeded.output;

  state.createSurface
    .mockResolvedValueOnce(makeFakeSurface(firstResetAndWrite))
    .mockResolvedValueOnce(makeFakeSurface(secondResetAndWrite));

  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("window", {
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });

  await act(async () => {
    renderer = create(
      <TerminalViewport
        advancedTypography={false}
        threadRef={threadRef}
        threadId={threadRef.threadId}
        terminalId="terminal-1"
        terminalLabel="Terminal 1"
        cwd="/repo"
        onSessionExited={state.otherCommand}
        focusRequestId={0}
        autoFocus={false}
        visible={true}
        resizeEpoch={0}
        drawerHeight={200}
        keybindings={[]}
      />,
      {
        createNodeMock: () => ({
          closest: () => null,
          contains: () => false,
          isConnected: true,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
      },
    );
  });

  expect(firstResetAndWrite).toHaveBeenCalledWith("initial-line\r\nsecond-line\r\n");

  // Trigger a runtime WASM crash via onFatalError.
  const firstOptions = state.createSurface.mock.calls[0]![1];
  await act(async () => {
    firstOptions.onFatalError?.(new WebAssembly.RuntimeError("unreachable"));
  });
  const alertNode = renderer!.root.find((node) => node.props.role === "alert");
  const retryButton = alertNode.findByType("button");

  // Clicking Retry creates a fresh surface and replays the full buffered output.
  await act(async () => {
    retryButton.props.onClick();
  });
  expect(state.createSurface).toHaveBeenCalledTimes(2);
  expect(secondResetAndWrite).toHaveBeenCalledWith("initial-line\r\nsecond-line\r\n");
});
