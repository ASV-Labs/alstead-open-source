// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockNavigate = vi.fn();
const mockSetOpenMobile = vi.fn();
let mockPathname = "/";
let mockIsMobile = true;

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
    mockNavigate.mockReset();
    mockSetOpenMobile.mockReset();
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

  it("renders all 5 utility controls as crisp icon-only buttons with aria-label and title on mobile", async () => {
    await act(async () => {
      root.render(<SidebarUtilityMenu />);
    });

    const menu = container.querySelector<HTMLUListElement>('[data-slot="sidebar-menu"]');
    expect(menu?.className).toContain("max-sm:justify-between");

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(5);

    const expectedLabels = ["Settings", "Pull Requests", "Live agents", "Board", "Usage"];
    for (const [index, label] of expectedLabels.entries()) {
      const button = buttons[index];
      expect(button?.getAttribute("aria-label")).toBe(label);
      expect(button?.getAttribute("title")).toBe(label);
      expect(button?.dataset.size).toBe("icon");
      // No visible text span inside icon-only buttons that would truncate on 390px screens.
      expect(button?.textContent?.trim()).toBe("");
    }
  });
});
