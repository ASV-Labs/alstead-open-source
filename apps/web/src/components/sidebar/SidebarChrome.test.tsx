// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockNavigate = vi.fn();
const mockSetOpenMobile = vi.fn();
const mockQuickToggleHalo = vi.fn<() => Promise<"armed" | "disarmed" | "needs_setup">>();
let mockPathname = "/";
let mockIsMobile = true;
let mockHaloState = {
  armed: false,
  status: "disarmed" as
    | "disarmed"
    | "armed"
    | "acting"
    | "awaiting_approval"
    | "user_takeover"
    | "error",
  pendingApprovals: [] as Array<{ id: string }>,
};

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: Record<string, unknown>) => <a {...props}>{children as never}</a>,
  useLocation: ({ select }: { select: (loc: { pathname: string }) => unknown }) =>
    select({ pathname: mockPathname }),
  useNavigate: () => mockNavigate,
}));

vi.mock("../../state/environments", () => ({
  usePullRequestsSupported: () => true,
}));

vi.mock("../../state/entities", () => ({
  useThreadShells: () => [],
}));

vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
}));

vi.mock("../../hooks/useHalo", () => ({
  useHaloState: () => mockHaloState,
  useHaloBridge: () => false,
  useHaloQuickToggle: () => mockQuickToggleHalo,
}));

vi.mock("../SidebarStageBackdrop", () => ({
  resolveEnvironmentIdentificationPillLabel: () => null,
  resolveSidebarStageBackdropVariant: () => null,
  SidebarStageBackdrop: () => null,
  useEnvironmentStageLabel: () => null,
}));

vi.mock("../ui/sidebar", () => ({
  SidebarFooter: ({ children }: { children?: React.ReactNode }) => <footer>{children}</footer>,
  SidebarMenu: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <ul data-slot="sidebar-menu" className={className}>
      {children}
    </ul>
  ),
  SidebarMenuItem: ({
    children,
    className,
  }: {
    children?: React.ReactNode;
    className?: string;
  }) => <li className={className}>{children}</li>,
  SidebarMenuButton: ({
    children,
    size,
    ...props
  }: React.ComponentProps<"button"> & { size?: string }) => (
    <button type="button" data-size={size} {...props}>
      {children}
    </button>
  ),
  SidebarTrigger: (props: React.ComponentProps<"button">) => <button type="button" {...props} />,
  useSidebar: () => ({
    isMobile: mockIsMobile,
    setOpenMobile: mockSetOpenMobile,
  }),
  useSidebarPagePresentation: () => false,
}));

vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: React.ReactElement }) => render,
  TooltipPopup: () => null,
}));

vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdatePill: () => null,
  SidebarUpdateArchitectureWarning: () => null,
}));

vi.mock("./SidebarProviderUpdatePill", () => ({
  SidebarProviderUpdatePill: () => null,
}));

vi.mock("./SidebarThreadUndoNotice", () => ({
  SidebarThreadUndoNotice: () => null,
}));

vi.mock("./mainAppLocation", () => ({
  isSidebarUtilityPage: (pathname: string) => pathname.startsWith("/settings"),
  useNavigateToMainApp: () => vi.fn(),
}));

import { SidebarUtilityMenu } from "./SidebarChrome";

describe("SidebarUtilityMenu mobile footer layout", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockPathname = "/";
    mockIsMobile = true;
    mockHaloState = {
      armed: false,
      status: "disarmed",
      pendingApprovals: [],
    };
    mockNavigate.mockReset();
    mockSetOpenMobile.mockReset();
    mockQuickToggleHalo.mockReset();
    mockQuickToggleHalo.mockResolvedValue("armed");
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

  it("renders all 6 utility controls as crisp icon-only buttons with aria-label and title on mobile", async () => {
    await act(async () => {
      root.render(<SidebarUtilityMenu />);
    });

    const menu = container.querySelector<HTMLUListElement>('[data-slot="sidebar-menu"]');
    expect(menu?.className).toContain("max-sm:justify-between");

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(6);

    const expectedItems = [
      { label: "Settings", title: "Settings" },
      { label: "Pull Requests", title: "Pull Requests" },
      { label: "Live agents", title: "Live agents" },
      { label: "Board", title: "Board" },
      { label: "Usage", title: "Usage" },
      {
        label: "HALO — Click to start hands-free control (right-click for settings)",
        title: "HALO",
      },
    ];
    for (const [index, { label, title }] of expectedItems.entries()) {
      const button = buttons[index];
      expect(button?.getAttribute("aria-label")).toBe(label);
      expect(button?.getAttribute("title")).toBe(title);
      expect(button?.dataset.size).toBe("icon");
      // No visible text span inside icon-only buttons that would truncate on 390px screens.
      expect(button?.textContent?.trim()).toBe("");
    }
  });

  it("toggles live hands-free HALO in place on left-click and opens /halo on right-click or missing permissions", async () => {
    mockHaloState = {
      armed: true,
      status: "armed",
      pendingApprovals: [],
    };
    mockQuickToggleHalo.mockResolvedValue("disarmed");

    await act(async () => {
      root.render(<SidebarUtilityMenu />);
    });

    const haloArmedButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="HALO — Live hands-free (click to stop, right-click for settings)"]',
    );
    expect(haloArmedButton).not.toBeNull();
    expect(haloArmedButton?.querySelector('[data-halo-dot="emerald"]')).not.toBeNull();

    // Left-click toggles hands-free directly without navigating away to settings.
    await act(async () => {
      haloArmedButton?.click();
      await Promise.resolve();
    });
    expect(mockSetOpenMobile).toHaveBeenCalledWith(false);
    expect(mockQuickToggleHalo).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();

    // Right-click always opens the HALO settings / control center page.
    await act(async () => {
      haloArmedButton?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
    });
    expect(mockNavigate).toHaveBeenCalledWith({ to: "/halo" });

    // When permissions are missing ("needs_setup"), left-click routes to /halo onboarding.
    mockNavigate.mockReset();
    mockQuickToggleHalo.mockResolvedValueOnce("needs_setup");
    await act(async () => {
      haloArmedButton?.click();
      await Promise.resolve();
    });
    expect(mockNavigate).toHaveBeenCalledWith({ to: "/halo" });
  });

  it("displays the pulsing amber indicator when HALO awaits approval", async () => {
    mockHaloState = {
      armed: true,
      status: "awaiting_approval",
      pendingApprovals: [{ id: "apr-1" }],
    };

    await act(async () => {
      root.render(<SidebarUtilityMenu />);
    });

    const haloApprovalButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="HALO — Approval needed"]',
    );
    expect(haloApprovalButton).not.toBeNull();
    expect(haloApprovalButton?.querySelector('[data-halo-dot="amber"]')).not.toBeNull();
  });

  it("displays distinct label and red indicator for error state", async () => {
    mockHaloState = {
      armed: true,
      status: "error",
      pendingApprovals: [],
    };

    await act(async () => {
      root.render(<SidebarUtilityMenu />);
    });

    const haloErrorButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="HALO — Error"]',
    );
    expect(haloErrorButton).not.toBeNull();
    expect(haloErrorButton?.querySelector('[data-halo-dot="red"]')).not.toBeNull();
  });

  it("displays distinct label and amber indicator for user_takeover state", async () => {
    mockHaloState = {
      armed: true,
      status: "user_takeover",
      pendingApprovals: [],
    };

    await act(async () => {
      root.render(<SidebarUtilityMenu />);
    });

    const haloTakeoverButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="HALO — Paused (user takeover)"]',
    );
    expect(haloTakeoverButton).not.toBeNull();
    expect(haloTakeoverButton?.querySelector('[data-halo-dot="amber"]')).not.toBeNull();
  });
});
