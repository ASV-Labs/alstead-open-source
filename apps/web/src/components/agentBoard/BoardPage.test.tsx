// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  Agent,
  AgentBoardSnapshot,
  BoardCard,
  EnvironmentId,
  ProjectId,
} from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  query: {
    data: null as AgentBoardSnapshot | null,
    error: null as string | null,
    isPending: false,
    refresh: vi.fn(),
  },
  mutateCommand: vi.fn(),
  projects: [
    {
      id: "proj-1" as ProjectId,
      environmentId: "env-1" as EnvironmentId,
      title: "Project One",
      isScratch: false,
    },
  ],
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-1" as EnvironmentId,
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => mocks.projects,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => mocks.query,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    agentBoardLive: () => ({ _tag: "agentBoardLive" }),
    mutateAgentBoard: { _tag: "mutateAgentBoard" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.mutateCommand,
}));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <main className={className}>{children}</main>
  ),
}));
vi.mock("../WorkspaceBackButton", () => ({
  WorkspaceBackButton: () => null,
}));
vi.mock("../WorkspaceBreadcrumb", () => ({
  WorkspaceBreadcrumb: ({ children }: { children: React.ReactNode }) => <nav>{children}</nav>,
  WorkspaceBreadcrumbItem: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ children }: { children: React.ReactNode }) => <header>{children}</header>,
}));
vi.mock("./AlsteadOnlineCards", () => ({
  AlsteadOnlineCards: () => null,
}));
vi.mock("./HireAgentDialog", () => ({
  HireAgentDialog: () => null,
}));

import { BoardPage } from "./BoardPage";

const sampleAgent = {
  id: "agent-1",
  name: "Alice",
  job: "Engineer",
  face: { shape: "blob", color: "blue", eyes: "dots" },
  defaultPermissionMode: "approval-required",
  projectIds: ["proj-1"],
  paused: false,
  retired: false,
  chats: [],
} as unknown as Agent;

const reviewCard = {
  id: "card-1",
  projectId: "proj-1",
  agentId: "agent-1",
  title: "Ship QA fixes",
  doneWhen: "All tests pass",
  status: "waiting",
  waitingOn: { type: "you", reason: "review", message: "Ready for review" },
  permissionMode: null,
  threadId: null,
  parentCardId: null,
  notes: null,
  lastRunStatus: null,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
  completedAt: null,
} as unknown as BoardCard;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mocks.query.data = null;
  mocks.query.error = null;
  mocks.query.isPending = false;
  mocks.query.refresh.mockReset();
  mocks.mutateCommand.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function setNativeValue(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("BoardPage", () => {
  it("hides Loading indicator once live subscription data arrives even while result.waiting stays true", () => {
    mocks.query.isPending = true;
    mocks.query.data = { agents: [sampleAgent], cards: [], projectSettings: [] };

    act(() => {
      root.render(<BoardPage />);
    });

    expect(container.textContent).not.toContain("Loading…");
    expect(container.textContent).toContain("Alice");
    // Chat icon button must not use native HTML title tooltip.
    const chatButton = container.querySelector('button[aria-label="Chat with Alice"]');
    expect(chatButton).not.toBeNull();
    expect(chatButton?.hasAttribute("title")).toBe(false);
  });

  it("shows Loading indicator only before initial data or error arrives", () => {
    mocks.query.isPending = true;
    mocks.query.data = null;
    mocks.query.error = null;

    act(() => {
      root.render(<BoardPage />);
    });

    expect(container.textContent).toContain("Loading…");
  });

  it("surfaces query errors with a Retry button instead of an empty state", () => {
    mocks.query.isPending = false;
    mocks.query.data = null;
    mocks.query.error = "Connection lost";

    act(() => {
      root.render(<BoardPage />);
    });

    expect(container.textContent).toContain("Connection lost");
    expect(container.textContent).not.toContain("No agents yet");

    const retryButton = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryButton).toBeDefined();
    act(() => {
      retryButton?.click();
    });
    expect(mocks.query.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps CardDialog open and preserves the review note when Send back fails, then closes on success", async () => {
    mocks.query.data = { agents: [sampleAgent], cards: [reviewCard], projectSettings: [] };
    mocks.mutateCommand
      .mockResolvedValueOnce({ _tag: "Failure" })
      .mockResolvedValueOnce({ _tag: "Success" });

    act(() => {
      root.render(<BoardPage />);
    });

    const cardTile = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Ship QA fixes"),
    );
    expect(cardTile).toBeDefined();
    act(() => {
      cardTile?.click();
    });

    const textarea = document.body.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="What should change"]',
    );
    expect(textarea).not.toBeNull();

    act(() => {
      setNativeValue(textarea!, "Please tighten the test");
    });

    const findSendBack = () =>
      [...document.body.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "Send back",
      );

    await act(async () => {
      findSendBack()?.click();
      await Promise.resolve();
    });

    // Dialog stayed open and preserved the typed note on failure.
    const textareaAfterFail = document.body.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="What should change"]',
    );
    expect(textareaAfterFail).not.toBeNull();
    expect(textareaAfterFail?.value).toBe("Please tighten the test");

    await act(async () => {
      findSendBack()?.click();
      await Promise.resolve();
    });

    // Dialog closed once mutation succeeded.
    expect(document.body.querySelector('textarea[aria-label="What should change"]')).toBeNull();
  });
});
