// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resolveSidebarIsMobile,
  Sidebar,
  SIDEBAR_MOBILE_BREAKPOINT_PX,
  SidebarInset,
  SidebarProvider,
} from "./sidebar";
import { resolveSidebarState } from "./sidebarState";

describe("responsive sidebar state", () => {
  it("uses mobile sheet visibility for the shared responsive state", () => {
    expect(resolveSidebarState({ isMobile: true, open: true, openMobile: false })).toBe(
      "collapsed",
    );
    expect(resolveSidebarState({ isMobile: true, open: false, openMobile: true })).toBe("expanded");
    expect(resolveSidebarState({ isMobile: false, open: true, openMobile: false })).toBe(
      "expanded",
    );
  });

  it("treats viewports below the breakpoint as mobile even if matchMedia lags", () => {
    expect(resolveSidebarIsMobile({ matchesMediaQuery: false, viewportWidth: 420 })).toBe(true);
    expect(
      resolveSidebarIsMobile({ matchesMediaQuery: false, viewportWidth: 820, breakpointPx: 848 }),
    ).toBe(true);
    expect(
      resolveSidebarIsMobile({ matchesMediaQuery: false, viewportWidth: 848, breakpointPx: 848 }),
    ).toBe(false);
    expect(resolveSidebarIsMobile({ matchesMediaQuery: true, viewportWidth: 1280 })).toBe(true);
    expect(
      resolveSidebarIsMobile({
        matchesMediaQuery: false,
        viewportWidth: null,
        breakpointPx: SIDEBAR_MOBILE_BREAKPOINT_PX,
      }),
    ).toBe(false);
  });
});

describe("Sidebar responsive collapse", () => {
  let root: Root;
  let container: HTMLDivElement;
  const originalInnerWidth = window.innerWidth;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: originalInnerWidth,
    });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: originalMatchMedia,
    });
    vi.unstubAllGlobals();
  });

  it.each([420, 820])(
    "collapses behind the drawer at %ipx without pinning a desktop sidebar gap",
    async (width) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

      await act(async () => {
        root.render(
          <SidebarProvider defaultOpen mobileBreakpoint={848}>
            <Sidebar collapsible="offcanvas" mobilePresentation="sheet">
              <div>Nav</div>
            </Sidebar>
            <SidebarInset>Main</SidebarInset>
          </SidebarProvider>,
        );
      });

      const wrapper = container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
      expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed");
      expect(wrapper.className).toContain("overflow-x-clip");
      expect(container.querySelector('[data-slot="sidebar-gap"]')).toBeNull();
    },
  );
});
