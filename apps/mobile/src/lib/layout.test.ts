import { describe, expect, it } from "vite-plus/test";

import {
  constrainAuxiliaryPaneWidth,
  deriveCenteredContentHorizontalPadding,
  deriveFileInspectorPaneLayout,
  deriveLayout,
  deriveThreadFeedInitialContentInset,
  deriveThreadWorkLogSizing,
  deriveWindowSizeClass,
  deriveWorkspacePaneLayout,
  EXPANDED_WINDOW_MIN_WIDTH,
  MEDIUM_WINDOW_MIN_WIDTH,
  SPLIT_LAYOUT_MIN_HEIGHT,
  SPLIT_LAYOUT_MIN_WIDTH,
} from "./layout";

describe("thread work-log text sizing", () => {
  it.each([11, 16, 22])(
    "keeps exact compact rows at base size %i without OS enlargement",
    (baseFontSize) => {
      expect(deriveThreadWorkLogSizing({ baseFontSize, fontScale: 1 })).toMatchObject({
        estimatedRowHeight: 28,
        fixedRowHeight: 28,
      });
    },
  );

  it.each([
    { baseFontSize: 16, fontScale: 1.25, estimatedRowHeight: 28 },
    { baseFontSize: 16, fontScale: 2, estimatedRowHeight: 38 },
    { baseFontSize: 22, fontScale: 2, estimatedRowHeight: 52 },
  ])(
    "measures accessibility text instead of locking it to the estimate: %j",
    ({ estimatedRowHeight, ...settings }) => {
      expect(deriveThreadWorkLogSizing(settings)).toMatchObject({
        estimatedRowHeight,
        fixedRowHeight: undefined,
      });
    },
  );

  it("invalidates native text measurements even when the minimum row height is unchanged", () => {
    const original = deriveThreadWorkLogSizing({ baseFontSize: 16, fontScale: 1 });
    for (const settings of [
      { baseFontSize: 16, fontScale: 1.1 },
      { baseFontSize: 17, fontScale: 1 },
    ]) {
      const resized = deriveThreadWorkLogSizing(settings);
      expect(resized.estimatedRowHeight).toBe(original.estimatedRowHeight);
      expect(resized.textSizeKey).not.toBe(original.textSizeKey);
    }
  });
});

describe("deriveThreadFeedInitialContentInset", () => {
  it("seeds Android scroll math with the composer overlay estimate", () => {
    expect(
      deriveThreadFeedInitialContentInset({
        platform: "android",
        usesNativeAutomaticInsets: false,
        bottomContentInset: 174,
      }),
    ).toEqual({ bottom: 174 });
  });

  it("does not double native iOS insets", () => {
    expect(
      deriveThreadFeedInitialContentInset({
        platform: "ios",
        usesNativeAutomaticInsets: true,
        bottomContentInset: 174,
      }),
    ).toBeUndefined();
  });
});

describe("resizable pane constraints", () => {
  it("preserves a useful main pane while constraining a trailing pane", () => {
    expect(constrainAuxiliaryPaneWidth({ preferredWidth: 440, availableWidth: 1_100 })).toBe(440);
    expect(constrainAuxiliaryPaneWidth({ preferredWidth: 440, availableWidth: 900 })).toBe(340);
    expect(constrainAuxiliaryPaneWidth({ preferredWidth: 100, availableWidth: 1_100 })).toBe(260);
  });
});

describe("deriveCenteredContentHorizontalPadding", () => {
  it("keeps the minimum padding while the viewport fits the reading width", () => {
    expect(
      deriveCenteredContentHorizontalPadding({
        viewportWidth: 744,
        maxContentWidth: 960,
        minimumPadding: 20,
      }),
    ).toBe(20);
  });

  it("centers only the content inside a wider full-width scroll host", () => {
    expect(
      deriveCenteredContentHorizontalPadding({
        viewportWidth: 1_032,
        maxContentWidth: 960,
        minimumPadding: 20,
      }),
    ).toBe(56);
  });

  it("supports unconstrained compact content", () => {
    expect(
      deriveCenteredContentHorizontalPadding({
        viewportWidth: 430,
        maxContentWidth: null,
        minimumPadding: 16,
      }),
    ).toBe(16);
  });
});

describe("deriveLayout", () => {
  it.each([
    { name: "small iPhone portrait", width: 375, height: 667 },
    { name: "large iPhone portrait", width: 430, height: 932 },
    { name: "small iPhone landscape", width: 667, height: 375 },
    { name: "large iPhone landscape", width: 932, height: 430 },
    { name: "short wide window", width: 1_024, height: 599 },
    { name: "narrow tall window", width: 719, height: 1_024 },
  ])("keeps a $name in the compact shell", ({ width, height }) => {
    expect(deriveLayout({ width, height })).toEqual({
      variant: "compact",
      usesSplitView: false,
      listPaneWidth: null,
      shellPadding: 0,
    });
  });

  it.each([
    { name: "small tablet portrait", width: 744, height: 1_133 },
    { name: "tablet landscape", width: 1_024, height: 768 },
    { name: "large resizable window", width: 1_366, height: 1_024 },
    { name: "foldable-sized window", width: 800, height: 700 },
  ])("uses the split shell for a $name", ({ width, height }) => {
    expect(deriveLayout({ width, height })).toMatchObject({
      variant: "split",
      usesSplitView: true,
    });
  });

  it("switches only after both space requirements are met", () => {
    expect(
      deriveLayout({ width: SPLIT_LAYOUT_MIN_WIDTH, height: SPLIT_LAYOUT_MIN_HEIGHT }).variant,
    ).toBe("split");
    expect(
      deriveLayout({ width: SPLIT_LAYOUT_MIN_WIDTH - 1, height: SPLIT_LAYOUT_MIN_HEIGHT }).variant,
    ).toBe("compact");
    expect(
      deriveLayout({ width: SPLIT_LAYOUT_MIN_WIDTH, height: SPLIT_LAYOUT_MIN_HEIGHT - 1 }).variant,
    ).toBe("compact");
  });

  it("keeps the sidebar within usable native-column bounds", () => {
    expect(deriveLayout({ width: 720, height: 1_000 }).listPaneWidth).toBe(280);
    expect(deriveLayout({ width: 1_024, height: 768 }).listPaneWidth).toBe(328);
    expect(deriveLayout({ width: 1_600, height: 1_000 }).listPaneWidth).toBe(380);
  });

  it("subtracts reserved leading rail width so foldable sidebars stay off the vertical hinge", () => {
    const foldableMetrics = {
      width: 616,
      height: 816,
      hasHinge: true,
      posture: "book" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 0, bottom: 0, left: 0, right: 0 },
      reservedRegions: [{ kind: "division" as const, x: 304, y: 0, width: 8, height: 816 }],
    };

    const withoutRail = deriveLayout({
      width: 616,
      height: 816,
      nativeMetrics: foldableMetrics,
    });
    expect(withoutRail).toMatchObject({
      variant: "split",
      usesSplitView: true,
      listPaneWidth: 304,
      listPaneGap: 8,
    });

    const withRail = deriveLayout({
      width: 616,
      height: 816,
      nativeMetrics: foldableMetrics,
      reservedLeadingWidth: 80,
    });
    expect(withRail).toMatchObject({
      variant: "split",
      usesSplitView: true,
      listPaneWidth: 224,
      listPaneGap: 8,
    });
    const panes = deriveWorkspacePaneLayout({
      layout: withRail,
      viewportWidth: 616 - 80,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: false,
    });
    expect(80 + (withRail.listPaneWidth ?? 0)).toBe(304);
    expect(panes.contentPaneWidth).toBe(304);
  });
});

describe("deriveWorkspacePaneLayout", () => {
  it("keeps the auxiliary pane out of a standard iPad detail column", () => {
    const layout = deriveLayout({ width: 1_194, height: 834 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_194,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
      }),
    ).toEqual({
      primarySidebarVisible: true,
      primarySidebarSuppressedByAuxiliary: false,
      contentPaneWidth: 814,
      supportsAuxiliaryPane: false,
      auxiliaryPaneVisible: false,
      auxiliaryPaneWidth: null,
    });
  });

  it("offers an auxiliary pane when maximizing a standard iPad landscape window", () => {
    const layout = deriveLayout({ width: 1_194, height: 834 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_194,
        primarySidebarPreferredVisible: false,
        auxiliaryPanePreferredVisible: true,
      }),
    ).toEqual({
      primarySidebarVisible: false,
      primarySidebarSuppressedByAuxiliary: false,
      contentPaneWidth: 1_194,
      supportsAuxiliaryPane: true,
      auxiliaryPaneVisible: true,
      auxiliaryPaneWidth: 320,
    });
  });

  it("prioritizes a trailing file inspector over the thread sidebar at medium widths", () => {
    const layout = deriveLayout({ width: 1_024, height: 1_366 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_024,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneRole: "inspector",
      }),
    ).toEqual({
      primarySidebarVisible: false,
      primarySidebarSuppressedByAuxiliary: true,
      contentPaneWidth: 1_024,
      supportsAuxiliaryPane: true,
      auxiliaryPaneVisible: true,
      auxiliaryPaneWidth: 287,
    });
  });

  it("keeps threads, content, and the file inspector visible in a large landscape window", () => {
    const layout = deriveLayout({ width: 1_366, height: 1_024 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_366,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneRole: "inspector",
      }),
    ).toEqual({
      primarySidebarVisible: true,
      primarySidebarSuppressedByAuxiliary: false,
      contentPaneWidth: 986,
      supportsAuxiliaryPane: true,
      auxiliaryPaneVisible: true,
      auxiliaryPaneWidth: 276,
    });
  });

  it("keeps an explicitly hidden thread sidebar hidden when the file inspector is visible", () => {
    const layout = deriveLayout({ width: 1_024, height: 1_366 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_024,
        primarySidebarPreferredVisible: false,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneRole: "inspector",
      }),
    ).toMatchObject({
      primarySidebarVisible: false,
      primarySidebarSuppressedByAuxiliary: false,
      auxiliaryPaneVisible: true,
    });
  });

  it("restores the thread sidebar when the file inspector is hidden", () => {
    const layout = deriveLayout({ width: 1_024, height: 1_366 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_024,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: false,
        auxiliaryPaneRole: "inspector",
      }),
    ).toMatchObject({
      primarySidebarVisible: true,
      primarySidebarSuppressedByAuxiliary: false,
      auxiliaryPaneVisible: false,
    });
  });

  it("keeps file navigation on the native stack below the inspector breakpoint", () => {
    const layout = deriveLayout({ width: 744, height: 1_133 });

    expect(deriveFileInspectorPaneLayout({ layout, viewportWidth: 744 })).toEqual({
      supported: false,
      width: null,
    });
    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 744,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneRole: "inspector",
      }),
    ).toMatchObject({
      primarySidebarVisible: true,
      supportsAuxiliaryPane: false,
      auxiliaryPaneVisible: false,
    });
  });

  it("supports three visible columns in a sufficiently large window", () => {
    const layout = deriveLayout({ width: 1_366, height: 1_024 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_366,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
      }),
    ).toMatchObject({
      primarySidebarVisible: true,
      contentPaneWidth: 986,
      supportsAuxiliaryPane: true,
      auxiliaryPaneVisible: true,
      auxiliaryPaneWidth: 276,
    });
  });

  it("uses a preferred inspector width when all three panes still fit", () => {
    const layout = deriveLayout({ width: 1_366, height: 1_024 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_366,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneRole: "inspector",
        auxiliaryPanePreferredWidth: 420,
      }),
    ).toMatchObject({
      primarySidebarVisible: true,
      auxiliaryPaneVisible: true,
      auxiliaryPaneWidth: 420,
    });
  });

  it("clamps a preferred supplementary width before squeezing the main pane", () => {
    const layout = deriveLayout({ width: 1_366, height: 1_024 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_366,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPanePreferredWidth: 460,
      }).auxiliaryPaneWidth,
    ).toBe(426);
  });

  it("respects a hidden auxiliary-pane preference", () => {
    const layout = deriveLayout({ width: 1_366, height: 1_024 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 1_366,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: false,
      }).auxiliaryPaneVisible,
    ).toBe(false);
  });

  it("never exposes workspace panes in compact layouts", () => {
    const layout = deriveLayout({ width: 430, height: 932 });

    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 430,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
      }),
    ).toMatchObject({
      primarySidebarVisible: false,
      supportsAuxiliaryPane: false,
      auxiliaryPaneVisible: false,
      auxiliaryPaneWidth: null,
    });
  });
});

describe("deriveWindowSizeClass", () => {
  it("classifies compact (<600), medium (600-839), and expanded (>=840) widths", () => {
    expect(deriveWindowSizeClass(411)).toBe("compact"); // Fold 8 Ultra cover
    expect(deriveWindowSizeClass(466)).toBe("compact"); // iPhone Duo cover
    expect(deriveWindowSizeClass(MEDIUM_WINDOW_MIN_WIDTH - 1)).toBe("compact");
    expect(deriveWindowSizeClass(MEDIUM_WINDOW_MIN_WIDTH)).toBe("medium");
    expect(deriveWindowSizeClass(616)).toBe("medium"); // Galaxy Z Fold 8 inner portrait
    expect(deriveWindowSizeClass(626)).toBe("medium"); // iPhone Duo inner
    expect(deriveWindowSizeClass(EXPANDED_WINDOW_MIN_WIDTH - 1)).toBe("medium");
    expect(deriveWindowSizeClass(EXPANDED_WINDOW_MIN_WIDTH)).toBe("expanded");
    expect(deriveWindowSizeClass(1_024)).toBe("expanded");
  });
});

describe("foldable Hinge-Split Dual-Canvas mode", () => {
  it("enables hinge-aligned Dual-Canvas on an unfolded Galaxy Z Fold (~673dp) by auto-suppressing the sidebar", () => {
    const foldMetrics = {
      width: 673,
      height: 841,
      hasHinge: true,
      posture: "book" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [{ kind: "division" as const, x: 332, y: 0, width: 9, height: 841 }],
    };
    const layout = deriveLayout({ ...foldMetrics, nativeMetrics: foldMetrics });
    expect(layout.usesSplitView).toBe(true);
    expect(layout.hasHinge).toBe(true);
    expect(layout.verticalDivision).toEqual({ x: 332, width: 9 });

    const inspector = deriveFileInspectorPaneLayout({ layout, viewportWidth: 673 });
    expect(inspector).toEqual({ supported: true, width: 332 });

    const panes = deriveWorkspacePaneLayout({
      layout,
      viewportWidth: 673,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPaneRole: "inspector",
    });
    expect(panes).toEqual({
      primarySidebarVisible: false,
      primarySidebarSuppressedByAuxiliary: true,
      contentPaneWidth: 673,
      supportsAuxiliaryPane: true,
      auxiliaryPaneVisible: true,
      auxiliaryPaneWidth: 332,
      auxiliaryPaneGap: 9,
      hingeAligned: true,
    });
  });

  it("splits 50/50 on a flat unfolded hinge foldable without a physical gap", () => {
    const flatFoldMetrics = {
      width: 712,
      height: 800,
      hasHinge: true,
      posture: "flat" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [],
    };
    const layout = deriveLayout({ ...flatFoldMetrics, nativeMetrics: flatFoldMetrics });
    const panes = deriveWorkspacePaneLayout({
      layout,
      viewportWidth: 712,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPaneRole: "inspector",
    });
    expect(panes.primarySidebarVisible).toBe(false);
    expect(panes.primarySidebarSuppressedByAuxiliary).toBe(true);
    expect(panes.supportsAuxiliaryPane).toBe(true);
    expect(panes.auxiliaryPaneVisible).toBe(true);
    expect(panes.auxiliaryPaneWidth).toBe(342);
    expect(panes.auxiliaryPaneGap).toBeUndefined();
  });

  it("aligns Dual-Canvas to the hinge on wide 4:3 foldables (896dp) when sidebar suppresses", () => {
    const fold43Metrics = {
      width: 896,
      height: 672,
      hasHinge: true,
      posture: "book" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [{ kind: "division" as const, x: 444, y: 0, width: 8, height: 672 }],
    };
    const layout = deriveLayout({ ...fold43Metrics, nativeMetrics: fold43Metrics });
    const panes = deriveWorkspacePaneLayout({
      layout,
      viewportWidth: 896,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPaneRole: "inspector",
    });
    expect(panes.primarySidebarSuppressedByAuxiliary).toBe(true);
    expect(panes.primarySidebarVisible).toBe(false);
    expect(panes.auxiliaryPaneWidth).toBe(444);
    expect(panes.auxiliaryPaneGap).toBe(8);
    expect(panes.hingeAligned).toBe(true);
  });

  it("snaps flat-unfolded Z Fold (765dp and 842dp + 80dp rail) to the 50% crease (P1-4, P2-2)", () => {
    const zfold765 = {
      width: 765,
      height: 765,
      hasHinge: true,
      posture: "flat" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [{ kind: "crease" as const, x: 382.5, y: 0, width: 0, height: 765 }],
    };
    const layout765 = deriveLayout({ ...zfold765, nativeMetrics: zfold765 });
    expect(layout765.listPaneWidth).toBe(383);
    expect(layout765.verticalCrease).toEqual({ x: 382.5, width: 0 });
    const panes765 = deriveWorkspacePaneLayout({
      layout: layout765,
      viewportWidth: 765,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPaneRole: "inspector",
    });
    expect(panes765.auxiliaryPaneWidth).toBe(383);
    expect(panes765.hingeAligned).toBe(true);
    expect(panes765.auxiliaryPaneGap).toBeUndefined();

    // Expanded 842.4dp with 80dp Android rail -> rail (80) + list (341) = 421dp on the crease
    const zfold842 = {
      width: 842.4,
      height: 842.4,
      hasHinge: true,
      posture: "flat" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [{ kind: "crease" as const, x: 421.2, y: 0, width: 0, height: 842.4 }],
    };
    const layout842 = deriveLayout({
      ...zfold842,
      nativeMetrics: zfold842,
      leadingChromeWidth: 80,
    });
    expect(layout842.listPaneWidth).toBe(341);
    const dualCanvas842 = deriveWorkspacePaneLayout({
      layout: deriveLayout({ ...zfold842, nativeMetrics: zfold842 }),
      viewportWidth: 842.4,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPaneRole: "inspector",
    });
    expect(dualCanvas842.auxiliaryPaneWidth).toBe(421);
    expect(dualCanvas842.hingeAligned).toBe(true);
  });

  it("accounts for leading 80dp rail in book posture >= 840dp (P2-2)", () => {
    const book841 = {
      width: 841,
      height: 700,
      hasHinge: true,
      posture: "book" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [{ kind: "division" as const, x: 420.5, y: 0, width: 0, height: 700 }],
    };
    const layout = deriveLayout({ ...book841, nativeMetrics: book841, leadingChromeWidth: 80 });
    expect(layout.listPaneWidth).toBe(341);
  });

  it("keeps 32% thread list when flat crease exceeds 420dp unless snapCreaseToPane is set (P1-4)", () => {
    const wideFold = {
      width: 950,
      height: 740,
      hasHinge: true,
      posture: "flat" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [{ kind: "crease" as const, x: 475, y: 0, width: 0, height: 740 }],
    };
    expect(deriveLayout({ ...wideFold, nativeMetrics: wideFold }).listPaneWidth).toBe(304);
    expect(
      deriveLayout({ ...wideFold, nativeMetrics: wideFold, snapCreaseToPane: true }).listPaneWidth,
    ).toBe(475);
  });

  it("avoids 260dp width cliff on plain tablets (820-1199dp) after suppressing the sidebar (P2-1)", () => {
    const tabletLayout = deriveLayout({ width: 900, height: 700 });
    const panes = deriveWorkspacePaneLayout({
      layout: tabletLayout,
      viewportWidth: 900,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPaneRole: "inspector",
      auxiliaryPanePreferredWidth: 330,
    });
    expect(panes.primarySidebarSuppressedByAuxiliary).toBe(true);
    expect(panes.primarySidebarVisible).toBe(false);
    expect(panes.auxiliaryPaneWidth).toBe(330);
  });

  it("keeps cover-screen windows compact when foldInWindow is false even after hasHinge latches (P3-9)", () => {
    const coverLandscape = {
      width: 680,
      height: 410,
      hasHinge: true,
      foldInWindow: false,
      posture: "flat" as const,
      horizontalSizeClass: "regular" as const,
      verticalBarEdge: "none" as const,
      safeArea: { top: 24, bottom: 16, left: 0, right: 0 },
      reservedRegions: [],
    };
    const layout = deriveLayout({ ...coverLandscape, nativeMetrics: coverLandscape });
    expect(layout.usesSplitView).toBe(false);
    expect(layout.variant).toBe("compact");
  });
});
