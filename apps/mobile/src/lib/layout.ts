import { scaledTypographyLineHeight } from "./appearancePreferences";
import { MOBILE_TYPOGRAPHY } from "./typography";
import type { NativeLayoutMetrics } from "./reserved-regions";

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Use available space, not device or orientation labels, to choose the shell.
 *
 * The height floor deliberately keeps every current iPhone in the compact shell
 * when it rotates to landscape, while still allowing iPad and foldable-sized
 * windows to adopt the persistent sidebar as they resize.
 */
/**
 * Standard adaptive window size classes (dp on Android, pt on iOS).
 * Layout choices key off window width class rather than device model names.
 */
export const MEDIUM_WINDOW_MIN_WIDTH = 600;
export const EXPANDED_WINDOW_MIN_WIDTH = 840;

export type WindowSizeClass = "compact" | "medium" | "expanded";

export function deriveWindowSizeClass(width: number): WindowSizeClass {
  if (!Number.isFinite(width) || width < MEDIUM_WINDOW_MIN_WIDTH) {
    return "compact";
  }
  if (width < EXPANDED_WINDOW_MIN_WIDTH) {
    return "medium";
  }
  return "expanded";
}

export const SPLIT_LAYOUT_MIN_WIDTH = 720;
export const SPLIT_LAYOUT_MIN_HEIGHT = 600;

export const SPLIT_SIDEBAR_MIN_WIDTH = 280;
const SPLIT_SIDEBAR_DEFAULT_MAX_WIDTH = 380;
const FOLDABLE_CREASE_THREADS_MAX_WIDTH = 420;
const FOLDABLE_SPLIT_DETAIL_MIN_WIDTH = 280;

export const AUXILIARY_PANE_MIN_CONTENT_WIDTH = 960;
export const CHAT_CONTENT_MAX_WIDTH = 960;
// min-h-8 uses the 14px rem configured in metro.config.js.
export const THREAD_WORK_ROW_MIN_HEIGHT = 28;

export function deriveThreadWorkLogSizing(input: {
  readonly baseFontSize: number;
  readonly fontScale: number;
}) {
  const lineHeight = scaledTypographyLineHeight(MOBILE_TYPOGRAPHY.footnote, input.baseFontSize);
  return {
    // Different text metrics can share the same minimum row height.
    textSizeKey: `${input.baseFontSize}:${input.fontScale}`,
    estimatedRowHeight: Math.max(
      THREAD_WORK_ROW_MIN_HEIGHT,
      Math.ceil(lineHeight * input.fontScale),
    ),
    // Native text can exceed its authored line height with accessibility scaling.
    // Leave those rows measured instead of promising LegendList an exact size.
    fixedRowHeight:
      input.fontScale <= 1 && lineHeight <= THREAD_WORK_ROW_MIN_HEIGHT
        ? THREAD_WORK_ROW_MIN_HEIGHT
        : undefined,
  };
}

export const AUXILIARY_PANE_MIN_WIDTH = 260;
export const AUXILIARY_PANE_MAX_WIDTH = 480;
const AUXILIARY_PANE_DEFAULT_MAX_WIDTH = 320;
const FILE_INSPECTOR_MIN_VIEWPORT_WIDTH = 820;
const FILE_INSPECTOR_MIN_MAIN_WIDTH = 560;
export const FOLDABLE_DUAL_CANVAS_MIN_WIDTH = 600;
const FOLDABLE_DUAL_CANVAS_MIN_MAIN_WIDTH = 280;

export type LayoutVariant = "compact" | "split";

export interface VerticalHingeDivision {
  readonly x: number;
  readonly width: number;
}

export interface Layout {
  readonly variant: LayoutVariant;
  readonly usesSplitView: boolean;
  readonly listPaneWidth: number | null;
  readonly listPaneGap?: number;
  readonly hasHinge?: boolean;
  readonly verticalDivision?: VerticalHingeDivision;
  readonly verticalCrease?: VerticalHingeDivision;
  readonly shellPadding: number;
}

export interface WorkspacePaneLayout {
  readonly primarySidebarVisible: boolean;
  readonly primarySidebarSuppressedByAuxiliary: boolean;
  readonly contentPaneWidth: number;
  readonly supportsAuxiliaryPane: boolean;
  readonly auxiliaryPaneVisible: boolean;
  readonly auxiliaryPaneWidth: number | null;
  readonly auxiliaryPaneGap?: number;
  readonly hingeAligned?: boolean;
}

export interface FileInspectorPaneLayout {
  readonly supported: boolean;
  readonly width: number | null;
}

export function deriveThreadFeedInitialContentInset(input: {
  readonly platform: string;
  readonly usesNativeAutomaticInsets: boolean;
  readonly bottomContentInset: number;
}): { readonly bottom: number } | undefined {
  if (input.platform !== "android" || input.usesNativeAutomaticInsets) {
    return undefined;
  }

  return { bottom: Math.max(0, input.bottomContentInset) };
}

export type WorkspaceAuxiliaryPaneRole = "supplementary" | "inspector";

export function deriveLayout(input: {
  readonly width: number;
  readonly height: number;
  readonly nativeMetrics?: NativeLayoutMetrics | null;
  /** Width of chrome placed before the list pane (e.g. Android 80dp navigation rail). */
  readonly leadingChromeWidth?: number;
  /** Alias for leadingChromeWidth (Cycle 1 foldable rail compatibility). */
  readonly reservedLeadingWidth?: number;
  /** Always snap to a flat vertical crease even when the sidebar would exceed 420dp (e.g. Board). */
  readonly snapCreaseToPane?: boolean;
}): Layout {
  const { width, height } = input;
  const metrics = input.nativeMetrics;
  const leadingChromeWidth =
    input.leadingChromeWidth !== undefined && Number.isFinite(input.leadingChromeWidth)
      ? Math.max(0, input.leadingChromeWidth)
      : input.reservedLeadingWidth !== undefined && Number.isFinite(input.reservedLeadingWidth)
        ? Math.max(0, input.reservedLeadingWidth)
        : 0;
  const usableWidth = width - (metrics?.safeArea.left ?? 0) - (metrics?.safeArea.right ?? 0);
  // UIKit's size class (iPhone Duo) and Android's Jetpack WindowManager
  // FoldingFeature (Galaxy Z Fold 8 / Fold 8 Ultra) both report foldable
  // geometry. Keep a floor of 600 dp/pt so a narrow multitasking window or
  // folded cover screen stays single-column while an unfolded 616-626 dp/pt
  // foldable enters two-pane list-detail cleanly.
  const hasFoldableGeometry =
    metrics &&
    (metrics.foldInWindow === true ||
      metrics.verticalBarEdge !== "none" ||
      metrics.reservedRegions.some(
        (region) => region.kind === "division" || region.kind === "crease",
      ) ||
      (metrics.foldInWindow === undefined && metrics.hasHinge === true));
  const wideEnoughForSplit = hasFoldableGeometry
    ? metrics.horizontalSizeClass === "regular" &&
      usableWidth >= MEDIUM_WINDOW_MIN_WIDTH &&
      height >= 400
    : width >= SPLIT_LAYOUT_MIN_WIDTH && height >= SPLIT_LAYOUT_MIN_HEIGHT;

  if (!wideEnoughForSplit) {
    return {
      variant: "compact",
      usesSplitView: false,
      listPaneWidth: null,
      shellPadding: 0,
    };
  }

  const division = metrics?.reservedRegions.find(
    (region) =>
      region.kind === "division" &&
      region.height >= height / 2 &&
      region.x - metrics.safeArea.left >= SPLIT_SIDEBAR_MIN_WIDTH &&
      (leadingChromeWidth === 0 || region.x - leadingChromeWidth - metrics.safeArea.left >= 120) &&
      width - region.x - region.width - metrics.safeArea.right >= FOLDABLE_SPLIT_DETAIL_MIN_WIDTH,
  );
  const crease = !division
    ? metrics?.reservedRegions.find(
        (region) =>
          region.kind === "crease" &&
          region.height >= height / 2 &&
          region.x - metrics.safeArea.left >= SPLIT_SIDEBAR_MIN_WIDTH &&
          width - region.x - region.width - metrics.safeArea.right >=
            FOLDABLE_SPLIT_DETAIL_MIN_WIDTH,
      )
    : undefined;

  const creaseSidebarWidth =
    crease !== undefined ? Math.round(crease.x - leadingChromeWidth) : null;
  const shouldSnapToCrease =
    creaseSidebarWidth !== null &&
    creaseSidebarWidth >= SPLIT_SIDEBAR_MIN_WIDTH &&
    (input.snapCreaseToPane === true || creaseSidebarWidth <= FOLDABLE_CREASE_THREADS_MAX_WIDTH);

  const listPaneWidth =
    division !== undefined
      ? Math.round(division.x - leadingChromeWidth)
      : shouldSnapToCrease && creaseSidebarWidth !== null
        ? creaseSidebarWidth
        : clamp(Math.round(width * 0.32), SPLIT_SIDEBAR_MIN_WIDTH, SPLIT_SIDEBAR_DEFAULT_MAX_WIDTH);

  return {
    variant: "split",
    usesSplitView: true,
    listPaneWidth,
    ...(division
      ? {
          listPaneGap: division.width,
          verticalDivision: { x: division.x, width: division.width },
        }
      : {}),
    ...(crease
      ? {
          verticalCrease: { x: crease.x, width: crease.width },
        }
      : {}),
    ...(metrics?.hasHinge === true ? { hasHinge: true } : {}),
    shellPadding: 0,
  };
}

function isFoldableDualCanvasViewport(
  layout: Layout,
  viewportWidth: number,
  allowDualCanvas?: boolean,
): boolean {
  if (!layout.usesSplitView || viewportWidth < FOLDABLE_DUAL_CANVAS_MIN_WIDTH) {
    return false;
  }
  if (layout.verticalDivision !== undefined || layout.verticalCrease !== undefined) {
    return true;
  }
  return (
    (allowDualCanvas === true || layout.hasHinge === true) &&
    viewportWidth < FILE_INSPECTOR_MIN_VIEWPORT_WIDTH
  );
}

export function deriveWorkspacePaneLayout(input: {
  readonly layout: Layout;
  readonly viewportWidth: number;
  readonly primarySidebarPreferredVisible: boolean;
  readonly auxiliaryPanePreferredVisible: boolean;
  readonly auxiliaryPaneRole?: WorkspaceAuxiliaryPaneRole;
  readonly auxiliaryPanePreferredWidth?: number;
  readonly allowDualCanvas?: boolean;
}): WorkspacePaneLayout {
  const viewportWidth = Math.max(0, input.viewportWidth);
  const auxiliaryPaneRole = input.auxiliaryPaneRole ?? "supplementary";
  const preferredPrimarySidebarVisible =
    input.layout.usesSplitView && input.primarySidebarPreferredVisible;
  const preferredPrimarySidebarWidth = preferredPrimarySidebarVisible
    ? (input.layout.listPaneWidth ?? 0) + (input.layout.listPaneGap ?? 0)
    : 0;

  if (auxiliaryPaneRole === "inspector") {
    const foldableDualCanvas = isFoldableDualCanvasViewport(
      input.layout,
      viewportWidth,
      input.allowDualCanvas,
    );
    const verticalHinge = input.layout.verticalDivision ?? input.layout.verticalCrease;
    const minMainWidth = foldableDualCanvas
      ? FOLDABLE_DUAL_CANVAS_MIN_MAIN_WIDTH
      : FILE_INSPECTOR_MIN_MAIN_WIDTH;
    const initialFileInspector = deriveFileInspectorPaneLayout({
      layout: input.layout,
      viewportWidth,
      preferredWidth: input.auxiliaryPanePreferredWidth,
      reservedLeadingWidth: preferredPrimarySidebarWidth,
      allowDualCanvas: input.allowDualCanvas,
    });
    const auxiliaryPaneVisible =
      initialFileInspector.supported && input.auxiliaryPanePreferredVisible;
    const primarySidebarSuppressedByAuxiliary =
      preferredPrimarySidebarVisible &&
      auxiliaryPaneVisible &&
      initialFileInspector.width !== null &&
      input.layout.listPaneWidth !== null &&
      (foldableDualCanvas ||
        viewportWidth -
          input.layout.listPaneWidth -
          (input.layout.listPaneGap ?? 0) -
          initialFileInspector.width <
          minMainWidth);
    const primarySidebarVisible =
      preferredPrimarySidebarVisible && !primarySidebarSuppressedByAuxiliary;
    const primarySidebarWidth = primarySidebarVisible ? preferredPrimarySidebarWidth : 0;
    const contentPaneWidth = Math.max(0, viewportWidth - primarySidebarWidth);
    // Recompute inspector width after sidebar suppression so tablets (820-1199dp)
    // aren't pinned at the 260dp floor by a sidebar that has already been hidden.
    const fileInspector = primarySidebarSuppressedByAuxiliary
      ? deriveFileInspectorPaneLayout({
          layout: input.layout,
          viewportWidth,
          preferredWidth: input.auxiliaryPanePreferredWidth,
          reservedLeadingWidth: 0,
          allowDualCanvas: input.allowDualCanvas,
        })
      : initialFileInspector;
    const hingeAlignedSplit =
      auxiliaryPaneVisible &&
      !primarySidebarVisible &&
      verticalHinge !== undefined &&
      verticalHinge.x >= FOLDABLE_DUAL_CANVAS_MIN_MAIN_WIDTH &&
      viewportWidth - verticalHinge.x - verticalHinge.width >= AUXILIARY_PANE_MIN_WIDTH;
    const auxiliaryPaneGap =
      hingeAlignedSplit && input.layout.verticalDivision && input.layout.verticalDivision.width > 0
        ? input.layout.verticalDivision.width
        : undefined;
    const auxiliaryPaneWidth = hingeAlignedSplit
      ? Math.round(viewportWidth - verticalHinge!.x - verticalHinge!.width)
      : fileInspector.width;

    return {
      primarySidebarVisible,
      primarySidebarSuppressedByAuxiliary,
      contentPaneWidth,
      supportsAuxiliaryPane: fileInspector.supported,
      auxiliaryPaneVisible,
      auxiliaryPaneWidth,
      ...(auxiliaryPaneGap !== undefined ? { auxiliaryPaneGap } : {}),
      ...(hingeAlignedSplit ? { hingeAligned: true } : {}),
    };
  }

  const contentPaneWidth = Math.max(0, viewportWidth - preferredPrimarySidebarWidth);
  const supportsAuxiliaryPane =
    input.layout.usesSplitView && contentPaneWidth >= AUXILIARY_PANE_MIN_CONTENT_WIDTH;
  const auxiliaryPaneVisible = supportsAuxiliaryPane && input.auxiliaryPanePreferredVisible;
  const defaultAuxiliaryPaneWidth = clamp(
    Math.round(contentPaneWidth * 0.28),
    AUXILIARY_PANE_MIN_WIDTH,
    AUXILIARY_PANE_DEFAULT_MAX_WIDTH,
  );

  return {
    primarySidebarVisible: preferredPrimarySidebarVisible,
    primarySidebarSuppressedByAuxiliary: false,
    contentPaneWidth,
    supportsAuxiliaryPane,
    auxiliaryPaneVisible,
    auxiliaryPaneWidth: supportsAuxiliaryPane
      ? constrainAuxiliaryPaneWidth({
          preferredWidth: input.auxiliaryPanePreferredWidth ?? defaultAuxiliaryPaneWidth,
          availableWidth: contentPaneWidth,
        })
      : null,
  };
}

export function deriveFileInspectorPaneLayout(input: {
  readonly layout: Layout;
  readonly viewportWidth: number;
  readonly preferredWidth?: number;
  readonly reservedLeadingWidth?: number;
  readonly allowDualCanvas?: boolean;
}): FileInspectorPaneLayout {
  const viewportWidth = Math.max(0, input.viewportWidth);
  const reservedLeadingWidth = Number.isFinite(input.reservedLeadingWidth)
    ? Math.max(0, input.reservedLeadingWidth ?? 0)
    : 0;
  const foldableDualCanvas = isFoldableDualCanvasViewport(
    input.layout,
    viewportWidth,
    input.allowDualCanvas,
  );
  const supported =
    input.layout.usesSplitView &&
    (viewportWidth >= FILE_INSPECTOR_MIN_VIEWPORT_WIDTH || foldableDualCanvas);

  if (!supported) {
    return { supported: false, width: null };
  }

  if (foldableDualCanvas) {
    const hinge = input.layout.verticalDivision ?? input.layout.verticalCrease;
    if (
      hinge !== undefined &&
      hinge.x >= FOLDABLE_DUAL_CANVAS_MIN_MAIN_WIDTH &&
      viewportWidth - hinge.x - hinge.width >= AUXILIARY_PANE_MIN_WIDTH
    ) {
      return {
        supported: true,
        width: Math.round(viewportWidth - hinge.x - hinge.width),
      };
    }
    const halfWidth = Math.round(viewportWidth * 0.48);
    return {
      supported: true,
      width: constrainAuxiliaryPaneWidth({
        preferredWidth: input.preferredWidth ?? halfWidth,
        availableWidth: viewportWidth,
        minMainWidth: FOLDABLE_DUAL_CANVAS_MIN_MAIN_WIDTH,
      }),
    };
  }

  const availableContentWidth = Math.max(0, viewportWidth - reservedLeadingWidth);
  return {
    supported: true,
    width: constrainAuxiliaryPaneWidth({
      preferredWidth:
        input.preferredWidth ??
        clamp(
          Math.round(availableContentWidth * 0.28),
          AUXILIARY_PANE_MIN_WIDTH,
          AUXILIARY_PANE_DEFAULT_MAX_WIDTH,
        ),
      availableWidth: availableContentWidth,
    }),
  };
}

/**
 * Keep an auxiliary pane within native-feeling bounds without squeezing its
 * neighboring content below a usable reading/editor width.
 */
export function constrainAuxiliaryPaneWidth(input: {
  readonly preferredWidth: number;
  readonly availableWidth: number;
  readonly minMainWidth?: number;
}): number {
  const safePreferredWidth = Number.isFinite(input.preferredWidth)
    ? input.preferredWidth
    : AUXILIARY_PANE_MIN_WIDTH;
  const availableWidth = Number.isFinite(input.availableWidth)
    ? Math.max(0, input.availableWidth)
    : 0;
  const minMainWidth = input.minMainWidth ?? FILE_INSPECTOR_MIN_MAIN_WIDTH;
  const maxWidth = Math.max(
    AUXILIARY_PANE_MIN_WIDTH,
    Math.min(AUXILIARY_PANE_MAX_WIDTH, availableWidth - minMainWidth),
  );
  return clamp(Math.round(safePreferredWidth), AUXILIARY_PANE_MIN_WIDTH, maxWidth);
}

export function deriveCenteredContentHorizontalPadding(input: {
  readonly viewportWidth: number;
  readonly maxContentWidth: number | null;
  readonly minimumPadding: number;
}): number {
  const viewportWidth = Number.isFinite(input.viewportWidth) ? Math.max(0, input.viewportWidth) : 0;
  const minimumPadding = Number.isFinite(input.minimumPadding)
    ? Math.max(0, input.minimumPadding)
    : 0;

  if (
    input.maxContentWidth === null ||
    !Number.isFinite(input.maxContentWidth) ||
    input.maxContentWidth <= 0
  ) {
    return minimumPadding;
  }

  return minimumPadding + Math.max(0, (viewportWidth - input.maxContentWidth) / 2);
}
