import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import {
  HERD_PANEL_HEIGHT,
  HERD_PANEL_WIDTH,
  herdPanelUrl,
  isHerdPanelWindow,
  resolveHerdPanelPosition,
} from "./HerdPanel.ts";

// A 1728x1117 MacBook display with a 25px menu bar.
const workArea = { x: 0, y: 25, width: 1728, height: 1092 };

describe("resolveHerdPanelPosition", () => {
  it("centres the panel under the menu-bar item", () => {
    const anchor = { x: 1300, y: 0, width: 40, height: 24 };
    expect(resolveHerdPanelPosition({ anchor, workArea })).toEqual({
      x: 1320 - HERD_PANEL_WIDTH / 2,
      y: 31,
    });
  });

  it("keeps the panel on screen when the item is near the right edge", () => {
    const anchor = { x: 1700, y: 0, width: 24, height: 24 };
    const { x } = resolveHerdPanelPosition({ anchor, workArea });
    expect(x + HERD_PANEL_WIDTH).toBeLessThanOrEqual(workArea.x + workArea.width);
  });

  it("opens at the top right of the screen without an anchor", () => {
    expect(resolveHerdPanelPosition({ anchor: null, workArea })).toEqual({
      x: 1728 - HERD_PANEL_WIDTH - 6,
      y: 31,
    });
  });

  it("ignores an empty anchor, as macOS reports for a hidden item", () => {
    expect(
      resolveHerdPanelPosition({ anchor: { x: 0, y: 0, width: 0, height: 0 }, workArea }),
    ).toEqual(resolveHerdPanelPosition({ anchor: null, workArea }));
  });

  it("stays inside a secondary display's work area", () => {
    const secondary = { x: -1920, y: 0, width: 1920, height: 1080 };
    const { x, y } = resolveHerdPanelPosition({ anchor: null, workArea: secondary });
    expect(x).toBeGreaterThanOrEqual(secondary.x);
    expect(x + HERD_PANEL_WIDTH).toBeLessThanOrEqual(secondary.x + secondary.width);
    expect(y + HERD_PANEL_HEIGHT).toBeLessThanOrEqual(secondary.y + secondary.height);
  });

  it("pins to the top left when the screen is smaller than the panel", () => {
    const tiny = { x: 0, y: 0, width: 300, height: 400 };
    expect(resolveHerdPanelPosition({ anchor: null, workArea: tiny })).toEqual({ x: 6, y: 0 });
  });
});

describe("herdPanelUrl", () => {
  it("adds the herd route to the app URL", () => {
    expect(herdPanelUrl("haven://app/")).toBe("haven://app/herd");
    expect(herdPanelUrl("http://localhost:5733")).toBe("http://localhost:5733/herd");
  });
});

describe("isHerdPanelWindow", () => {
  it("is false before the panel exists", () => {
    expect(isHerdPanelWindow({ id: 1 } as never)).toBe(false);
    expect(isHerdPanelWindow(null)).toBe(false);
  });
});
