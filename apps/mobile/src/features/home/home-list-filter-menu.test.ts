import { describe, expect, it, vi } from "vite-plus/test";

import { buildHomeListFilterMenu } from "./home-list-filter-menu";

describe("buildHomeListFilterMenu", () => {
  it("adds a project scope submenu that selects and clears the same scope as the chips", () => {
    const onProjectChange = vi.fn();
    const menu = buildHomeListFilterMenu({
      environments: [],
      projects: [
        { key: "environment-1:project-1", label: "Codething" },
        { key: "environment-1:project-2", label: "Website" },
      ],
      selectedEnvironmentId: null,
      selectedProjectKey: "environment-1:project-1",
      needsAttentionOnly: false,
      onEnvironmentChange: vi.fn(),
      onProjectChange,
      onNeedsAttentionChange: vi.fn(),
    });

    const projectMenu = menu.items.find(
      (item) => item.type === "submenu" && item.title === "Project",
    );
    expect(menu.items.some((item) => item.title === "Settings")).toBe(false);
    expect(projectMenu).toMatchObject({
      type: "submenu",
      items: [
        { title: "All projects", state: "off" },
        { title: "Codething", state: "on" },
        { title: "Website", state: "off" },
      ],
    });
    if (projectMenu?.type !== "submenu") throw new Error("Expected project submenu");

    projectMenu.items[0]?.onPress();
    projectMenu.items[2]?.onPress();
    expect(onProjectChange).toHaveBeenNthCalledWith(1, null);
    expect(onProjectChange).toHaveBeenNthCalledWith(2, "environment-1:project-2");
  });

  it("leads with a needs-attention toggle that turns itself off when chosen again", () => {
    const onNeedsAttentionChange = vi.fn();
    const build = (needsAttentionOnly: boolean) =>
      buildHomeListFilterMenu({
        environments: [],
        projects: [],
        selectedEnvironmentId: null,
        selectedProjectKey: null,
        needsAttentionOnly,
        onEnvironmentChange: vi.fn(),
        onProjectChange: vi.fn(),
        onNeedsAttentionChange,
      });

    const off = build(false).items[0];
    const on = build(true).items[0];
    expect(off).toMatchObject({ type: "action", title: "Needs attention", state: "off" });
    expect(on).toMatchObject({ type: "action", title: "Needs attention", state: "on" });

    if (off?.type !== "action" || on?.type !== "action") throw new Error("Expected actions");
    off.onPress();
    on.onPress();
    expect(onNeedsAttentionChange).toHaveBeenNthCalledWith(1, true);
    expect(onNeedsAttentionChange).toHaveBeenNthCalledWith(2, false);
  });
});
