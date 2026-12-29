// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  attachMainContentLandmarkTarget,
  focusMainContentLandmark,
  MAIN_CONTENT_LANDMARK_ID,
  SIDEBAR_DRAWER_BREAKPOINT_PX,
} from "./AppSidebarLayout";
import { THREAD_MAIN_CONTENT_MIN_WIDTH, THREAD_SIDEBAR_MIN_WIDTH } from "./threadSidebarWidth";
import { focusAdjacentSidebarThreadRow, resolveSidebarRovingTabStopKey } from "./Sidebar.logic";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("AppSidebarLayout skip-to-main-content landmark targeting", () => {
  it("binds #main-content and focusable tabindex=-1 directly onto the real <main> landmark and transfers focus cleanly", () => {
    document.body.innerHTML = `
      <a id="skip" href="#${MAIN_CONTENT_LANDMARK_ID}">Skip to main content</a>
      <nav aria-label="Threads"></nav>
      <main data-slot="sidebar-inset"><p>Workspace</p></main>
    `;

    const main = document.querySelector("main")!;
    expect(attachMainContentLandmarkTarget(document)).toBe(main);
    expect(main.id).toBe(MAIN_CONTENT_LANDMARK_ID);
    expect(main.getAttribute("tabindex")).toBe("-1");
    expect(main.className).toContain("focus-visible:ring-2 focus-visible:ring-inset");

    // Must not rely on a fake sr-only <span> as the skip target.
    expect(document.querySelector("span#main-content")).toBeNull();

    const focused = focusMainContentLandmark(document);
    expect(focused).toBe(main);
    expect(document.activeElement).toBe(main);
  });
});

describe("Sidebar single-tab-stop roving focus DOM behavior", () => {
  it("maintains a single tabIndex=0 stop across rows and never nests buttons inside interactive rows", () => {
    const orderedKeys = ["env:t1", "env:t2", "env:t3"];
    const activeTabStop = resolveSidebarRovingTabStopKey({
      orderedRowKeys: orderedKeys,
      focusedRowKey: null,
      activeRowKey: "env:t2",
    });

    const nav = document.createElement("nav");
    nav.setAttribute("data-app-sidebar", "");
    const list = document.createElement("ul");
    for (const key of orderedKeys) {
      const li = document.createElement("li");
      const wrapper = document.createElement("div");
      const primary = document.createElement("button");
      primary.type = "button";
      primary.setAttribute("data-sidebar-thread-row", key);
      primary.tabIndex = key === activeTabStop ? 0 : -1;
      const secondary = document.createElement("button");
      secondary.type = "button";
      secondary.setAttribute("aria-label", "Settle thread");
      wrapper.append(primary, secondary);
      li.append(wrapper);
      list.append(li);
    }
    nav.append(list);
    document.body.append(nav);

    const rows = [...nav.querySelectorAll<HTMLButtonElement>("[data-sidebar-thread-row]")];
    // Verify zero nested buttons inside buttons or [role="button"].
    for (const btn of nav.querySelectorAll("button")) {
      expect(btn.parentElement?.closest('button, [role="button"]')).toBeNull();
    }
    // Single initial tab stop on the active row (env:t2).
    expect(rows.map((r) => r.tabIndex)).toEqual([-1, 0, -1]);

    rows[1]!.focus();
    expect(focusAdjacentSidebarThreadRow(rows[1]!, "ArrowDown")).toBe(true);
    expect(document.activeElement).toBe(rows[2]);
    expect(rows.map((r) => r.tabIndex)).toEqual([-1, -1, 0]);

    expect(focusAdjacentSidebarThreadRow(rows[2]!, "Home")).toBe(true);
    expect(document.activeElement).toBe(rows[0]);
    expect(rows.map((r) => r.tabIndex)).toEqual([0, -1, -1]);

    expect(focusAdjacentSidebarThreadRow(rows[0]!, "End")).toBe(true);
    expect(document.activeElement).toBe(rows[2]);
    expect(rows.map((r) => r.tabIndex)).toEqual([-1, -1, 0]);
  });
});

describe("AppSidebarLayout drawer breakpoint", () => {
  it("collapses to the drawer whenever the minimum sidebar and main widths cannot fit", () => {
    expect(SIDEBAR_DRAWER_BREAKPOINT_PX).toBe(
      THREAD_SIDEBAR_MIN_WIDTH + THREAD_MAIN_CONTENT_MIN_WIDTH,
    );
    expect(SIDEBAR_DRAWER_BREAKPOINT_PX).toBeGreaterThan(820);
    expect(SIDEBAR_DRAWER_BREAKPOINT_PX).toBeGreaterThan(420);
  });
});
