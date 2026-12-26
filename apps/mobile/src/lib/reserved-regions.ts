export type FoldingPosture = "flat" | "book" | "tabletop";

export interface ReservedRegion {
  readonly kind: "division" | "crease" | "occlusion";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeLayoutMetrics {
  readonly width: number;
  readonly height: number;
  readonly hasHinge?: boolean;
  /** True only while a physical fold/hinge is actively present in this window (false on cover screen). */
  readonly foldInWindow?: boolean;
  readonly posture?: FoldingPosture;
  readonly horizontalSizeClass: "compact" | "regular";
  readonly verticalBarEdge: "none" | "left" | "right";
  readonly safeArea: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  };
  readonly reservedRegions: ReadonlyArray<ReservedRegion>;
}

export interface TabletopSplit {
  /** Height of the upper display above the horizontal hinge. */
  readonly upperHeight: number;
  /** Thickness of the horizontal hinge / fold band. */
  readonly hingeHeight: number;
  /** Height of the lower display below the horizontal hinge. */
  readonly lowerHeight: number;
}

/**
 * When a foldable is half-opened horizontally (tabletop posture), returns the
 * upper/lower display split so scrollable reading surfaces stay above the hinge
 * and interactive controls (like the composer) sit cleanly below it.
 */
export function deriveTabletopSplit(metrics: NativeLayoutMetrics | null): TabletopSplit | null {
  if (!metrics) return null;
  if (metrics.posture === "flat" || metrics.posture === "book") return null;
  if (metrics.posture !== "tabletop" && metrics.hasHinge !== true) return null;
  const horizontalDivision = metrics.reservedRegions.find(
    (region) => region.kind === "division" && region.width >= metrics.width / 2,
  );
  if (!horizontalDivision) return null;
  const upperHeight = Math.max(0, Math.round(horizontalDivision.y));
  const hingeHeight = Math.max(0, Math.round(horizontalDivision.height));
  const lowerHeight = Math.max(0, Math.round(metrics.height - upperHeight - hingeHeight));
  if (upperHeight < 120 || lowerHeight < 120) return null;
  return { upperHeight, hingeHeight, lowerHeight };
}

/**
 * Keep bottom controls in one usable region. A book-like fold selects the
 * larger side; a horizontal fold leaves the controls on the lower display.
 * Text and other scrollable content can continue to use the full canvas.
 */
export function deriveBottomControlInsets(metrics: NativeLayoutMetrics | null) {
  if (!metrics) return { left: 0, right: 0, bottom: 0 };
  let left = metrics.safeArea.left;
  let right = metrics.width - metrics.safeArea.right;
  let bottom = metrics.height;
  for (const region of metrics.reservedRegions) {
    if (region.kind === "crease") continue;
    const x = Math.max(left, region.x);
    const endX = Math.min(right, region.x + region.width);
    const y = Math.max(0, region.y);
    const endY = Math.min(bottom, region.y + region.height);
    if (endX <= x || endY <= y) continue;
    if (region.kind === "division" && region.height >= metrics.height / 2) {
      if (right - endX >= x - left) left = endX;
      else right = x;
    } else if (endY >= bottom - metrics.safeArea.bottom) {
      // An occlusion at the bottom can also occupy just one corner.
      if (region.width >= right - left) bottom = y;
      else if (right - endX >= x - left) left = endX;
      else right = x;
    }
  }
  return { left, right: metrics.width - right, bottom: metrics.height - bottom };
}
