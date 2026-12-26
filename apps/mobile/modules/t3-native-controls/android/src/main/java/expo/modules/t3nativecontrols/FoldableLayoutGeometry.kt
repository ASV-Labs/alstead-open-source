package expo.modules.t3nativecontrols

import kotlin.math.max
import kotlin.math.min

/**
 * Pure geometry translation from Android pixels + Jetpack WindowManager
 * FoldingFeature descriptors into the cross-platform NativeLayoutMetrics payload
 * consumed by `apps/mobile/src/lib/layout.ts` and `reserved-regions.ts`.
 */
internal data class RectPx(
  val left: Int,
  val top: Int,
  val right: Int,
  val bottom: Int
) {
  val width: Int get() = max(0, right - left)
  val height: Int get() = max(0, bottom - top)
}

internal enum class FoldingOrientation { VERTICAL, HORIZONTAL }

internal enum class FoldingState { FLAT, HALF_OPENED }

internal data class FoldingFeatureSnapshot(
  val boundsInWindowPx: RectPx,
  val orientation: FoldingOrientation,
  val state: FoldingState,
  val isSeparating: Boolean,
  val isOccludingFull: Boolean
)

internal data class SafeAreaPx(
  val top: Int,
  val bottom: Int,
  val left: Int,
  val right: Int
)

internal object FoldableLayoutGeometry {
  private const val REGULAR_WIDTH_DP = 600.0

  fun buildMetricsMap(
    viewBoundsInWindowPx: RectPx,
    density: Float,
    safeAreaPx: SafeAreaPx,
    foldingFeatures: List<FoldingFeatureSnapshot>,
    latchedHasHinge: Boolean
  ): Map<String, Any> {
    val safeDensity = if (density > 0f) density.toDouble() else 1.0
    val widthDp = viewBoundsInWindowPx.width / safeDensity
    val heightDp = viewBoundsInWindowPx.height / safeDensity
    val hasHinge = latchedHasHinge || foldingFeatures.isNotEmpty()
    val foldInWindow = foldingFeatures.isNotEmpty()

    var posture = "flat"
    val reservedRegions = mutableListOf<Map<String, Any>>()

    for (feature in foldingFeatures) {
      if (feature.state == FoldingState.HALF_OPENED) {
        posture = when (feature.orientation) {
          FoldingOrientation.HORIZONTAL -> "tabletop"
          FoldingOrientation.VERTICAL -> "book"
        }
      }

      translateFeatureToRegion(
        feature = feature,
        viewBoundsInWindowPx = viewBoundsInWindowPx,
        safeDensity = safeDensity,
      )?.let(reservedRegions::add)
    }

    val horizontalSizeClass = if (widthDp >= REGULAR_WIDTH_DP) "regular" else "compact"

    return mapOf(
      "width" to widthDp,
      "height" to heightDp,
      "hasHinge" to hasHinge,
      "foldInWindow" to foldInWindow,
      "posture" to posture,
      "horizontalSizeClass" to horizontalSizeClass,
      "verticalBarEdge" to "none",
      "safeArea" to mapOf(
        "top" to (safeAreaPx.top / safeDensity),
        "bottom" to (safeAreaPx.bottom / safeDensity),
        "left" to (safeAreaPx.left / safeDensity),
        "right" to (safeAreaPx.right / safeDensity)
      ),
      "reservedRegions" to reservedRegions
    )
  }

  private fun translateFeatureToRegion(
    feature: FoldingFeatureSnapshot,
    viewBoundsInWindowPx: RectPx,
    safeDensity: Double
  ): Map<String, Any>? {
    val isFlatCrease =
      !feature.isSeparating &&
        !feature.isOccludingFull &&
        feature.state != FoldingState.HALF_OPENED

    val clippedLeft = max(viewBoundsInWindowPx.left, feature.boundsInWindowPx.left)
    val clippedTop = max(viewBoundsInWindowPx.top, feature.boundsInWindowPx.top)
    val clippedRight = min(viewBoundsInWindowPx.right, feature.boundsInWindowPx.right)
    val clippedBottom = min(viewBoundsInWindowPx.bottom, feature.boundsInWindowPx.bottom)

    // A zero-thickness crease (soft fold) still splits the two panes when flat,
    // book, or tabletop; emit a 0dp line at the crease coordinate.
    val intersectsVertically = clippedBottom > clippedTop || (
      feature.orientation == FoldingOrientation.HORIZONTAL &&
        feature.boundsInWindowPx.top in viewBoundsInWindowPx.top..viewBoundsInWindowPx.bottom
      )
    val intersectsHorizontally = clippedRight > clippedLeft || (
      feature.orientation == FoldingOrientation.VERTICAL &&
        feature.boundsInWindowPx.left in viewBoundsInWindowPx.left..viewBoundsInWindowPx.right
      )

    if (!intersectsVertically || !intersectsHorizontally) {
      return null
    }

    val localX = max(0.0, (clippedLeft - viewBoundsInWindowPx.left) / safeDensity)
    val localY = max(0.0, (clippedTop - viewBoundsInWindowPx.top) / safeDensity)
    val localW = max(0.0, (clippedRight - clippedLeft) / safeDensity)
    val localH = max(0.0, (clippedBottom - clippedTop) / safeDensity)

    val kind = when {
      feature.isSeparating || feature.state == FoldingState.HALF_OPENED -> "division"
      isFlatCrease -> "crease"
      else -> "occlusion"
    }

    return mapOf(
      "kind" to kind,
      "x" to localX,
      "y" to localY,
      "width" to localW,
      "height" to localH
    )
  }
}
