import { describe, expect, it } from "vite-plus/test";
import {
  deriveBottomControlInsets,
  deriveTabletopSplit,
  type NativeLayoutMetrics,
} from "./reserved-regions";
import { deriveLayout, deriveWorkspacePaneLayout } from "./layout";

const innerDisplay: NativeLayoutMetrics = {
  width: 960,
  height: 560,
  horizontalSizeClass: "regular",
  verticalBarEdge: "right",
  safeArea: { top: 0, bottom: 20, left: 8, right: 72 },
  reservedRegions: [],
};

describe("bottom controls around reserved regions", () => {
  it("respects asymmetric side controls without reserving the bottom twice", () => {
    expect(deriveBottomControlInsets(innerDisplay)).toEqual({ left: 8, right: 72, bottom: 0 });
  });

  it("leaves ordinary non-native clients unchanged", () => {
    expect(deriveBottomControlInsets(null)).toEqual({ left: 0, right: 0, bottom: 0 });
  });

  it("keeps the editor entirely on one side of a book fold", () => {
    const insets = deriveBottomControlInsets({
      ...innerDisplay,
      reservedRegions: [{ kind: "division", x: 456, y: 0, width: 48, height: 560 }],
    });
    expect(insets).toEqual({ left: 8, right: 504, bottom: 0 });
    expect(innerDisplay.width - insets.left - insets.right).toBeGreaterThan(320);
  });

  it("keeps controls below a horizontal fold in a hands-free pose", () => {
    expect(
      deriveBottomControlInsets({
        ...innerDisplay,
        reservedRegions: [{ kind: "division", x: 0, y: 240, width: 960, height: 40 }],
      }),
    ).toEqual({ left: 8, right: 72, bottom: 0 });
  });

  it("moves a control away from a bottom camera while leaving a top camera alone", () => {
    expect(
      deriveBottomControlInsets({
        ...innerDisplay,
        reservedRegions: [
          { kind: "occlusion", x: 8, y: 0, width: 60, height: 60 },
          { kind: "occlusion", x: 8, y: 510, width: 60, height: 50 },
        ],
      }),
    ).toEqual({ left: 68, right: 72, bottom: 0 });
  });

  it("restores the full editor width when the device opens flat", () => {
    const folded = {
      ...innerDisplay,
      reservedRegions: [{ kind: "division" as const, x: 456, y: 0, width: 48, height: 560 }],
    };
    expect(deriveBottomControlInsets(folded)).not.toEqual(deriveBottomControlInsets(innerDisplay));
    expect(deriveBottomControlInsets(innerDisplay)).toEqual({ left: 8, right: 72, bottom: 0 });
  });
});

describe("Duo workspace sizing", () => {
  it("shows both columns on a short regular-width inner display", () => {
    const layout = deriveLayout({ ...innerDisplay, nativeMetrics: innerDisplay });
    expect(layout.usesSplitView).toBe(true);
    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: innerDisplay.width,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: false,
      }).contentPaneWidth,
    ).toBeGreaterThan(320);
  });

  it("keeps an ordinary phone compact when it rotates", () => {
    expect(deriveLayout({ width: 852, height: 393 }).usesSplitView).toBe(false);
    for (const [width, height] of [
      [932, 430],
      [650, 500],
    ]) {
      const metrics: NativeLayoutMetrics = {
        ...innerDisplay,
        width: width!,
        height: height!,
        verticalBarEdge: "none",
        safeArea: { top: 0, bottom: 20, left: 59, right: 59 },
      };
      expect(deriveLayout({ ...metrics, nativeMetrics: metrics }).usesSplitView).toBe(false);
      const cameraMetrics = {
        ...metrics,
        reservedRegions: [{ kind: "occlusion" as const, x: 0, y: 0, width: 60, height: 60 }],
      };
      expect(deriveLayout({ ...cameraMetrics, nativeMetrics: cameraMetrics }).usesSplitView).toBe(
        false,
      );
    }
    expect(
      deriveLayout({
        width: 960,
        height: 560,
        nativeMetrics: {
          ...innerDisplay,
          horizontalSizeClass: "compact",
        },
      }).usesSplitView,
    ).toBe(false);
  });

  it("requires enough safe width for both panes in a multitasking window", () => {
    const metrics = { ...innerDisplay, width: 660 };
    expect(deriveLayout({ ...metrics, nativeMetrics: metrics }).usesSplitView).toBe(false);
  });

  it("aligns the panes to the book fold and accounts for the reserved gap", () => {
    const metrics = {
      ...innerDisplay,
      reservedRegions: [{ kind: "division" as const, x: 456, y: 0, width: 48, height: 560 }],
    };
    const layout = deriveLayout({ ...metrics, nativeMetrics: metrics });
    expect(layout.listPaneWidth).toBe(456);
    expect(layout.listPaneGap).toBe(48);
    const panes = deriveWorkspacePaneLayout({
      layout,
      viewportWidth: 960,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: false,
    });
    expect(panes.contentPaneWidth).toBe(456);
    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 960,
        primarySidebarPreferredVisible: false,
        auxiliaryPanePreferredVisible: false,
      }).contentPaneWidth,
    ).toBe(960);
  });
});

describe("Galaxy Z Fold 8, Fold 8 Ultra & tabletop posture", () => {
  it("opens two hinge-aligned panes on Galaxy Z Fold 8 portrait inner display (~616 dp)", () => {
    const fold8Portrait: NativeLayoutMetrics = {
      width: 616,
      height: 816,
      hasHinge: true,
      posture: "book",
      horizontalSizeClass: "regular",
      verticalBarEdge: "none",
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [{ kind: "division", x: 304, y: 0, width: 8, height: 816 }],
    };
    const layout = deriveLayout({ ...fold8Portrait, nativeMetrics: fold8Portrait });
    expect(layout.usesSplitView).toBe(true);
    expect(layout.listPaneWidth).toBe(304);
    expect(layout.listPaneGap).toBe(8);
  });

  it("keeps Galaxy Z Fold 8 Ultra tall cover screen compact", () => {
    const fold8UltraCover: NativeLayoutMetrics = {
      width: 411,
      height: 960,
      hasHinge: true,
      posture: "flat",
      horizontalSizeClass: "compact",
      verticalBarEdge: "none",
      safeArea: { top: 32, bottom: 16, left: 0, right: 0 },
      reservedRegions: [],
    };
    expect(deriveLayout({ ...fold8UltraCover, nativeMetrics: fold8UltraCover }).usesSplitView).toBe(
      false,
    );
  });

  it("derives upper/lower tabletop split when Android reports a horizontal half-opened hinge", () => {
    const tabletop: NativeLayoutMetrics = {
      width: 816,
      height: 616,
      hasHinge: true,
      posture: "tabletop",
      horizontalSizeClass: "regular",
      verticalBarEdge: "none",
      safeArea: { top: 0, bottom: 0, left: 0, right: 0 },
      reservedRegions: [{ kind: "division", x: 0, y: 304, width: 816, height: 8 }],
    };
    expect(deriveTabletopSplit(tabletop)).toEqual({
      upperHeight: 304,
      hingeHeight: 8,
      lowerHeight: 304,
    });
    expect(deriveTabletopSplit({ ...tabletop, posture: "flat" })).toBeNull();
  });
});
