package expo.modules.t3nativecontrols

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FoldableLayoutGeometryTest {
  @Test
  fun galaxyZFold8UnfoldedBookPostureEmitsVerticalDivisionAndRegularSizeClass() {
    // Galaxy Z Fold 8 inner screen: 1848 x 2448 px @ density 3.0 -> 616 x 816 dp
    val metrics = FoldableLayoutGeometry.buildMetricsMap(
      viewBoundsInWindowPx = RectPx(0, 0, 1848, 2448),
      density = 3.0f,
      safeAreaPx = SafeAreaPx(top = 72, bottom = 48, left = 0, right = 0),
      foldingFeatures = listOf(
        FoldingFeatureSnapshot(
          boundsInWindowPx = RectPx(912, 0, 936, 2448),
          orientation = FoldingOrientation.VERTICAL,
          state = FoldingState.HALF_OPENED,
          isSeparating = true,
          isOccludingFull = false
        )
      ),
      latchedHasHinge = false
    )

    assertEquals(616.0, metrics["width"])
    assertEquals(816.0, metrics["height"])
    assertEquals(true, metrics["hasHinge"])
    assertEquals("book", metrics["posture"])
    assertEquals("regular", metrics["horizontalSizeClass"])

    @Suppress("UNCHECKED_CAST")
    val regions = metrics["reservedRegions"] as List<Map<String, Any>>
    assertEquals(1, regions.size)
    assertEquals("division", regions[0]["kind"])
    assertEquals(304.0, regions[0]["x"])
    assertEquals(8.0, regions[0]["width"])
    assertEquals(816.0, regions[0]["height"])
  }

  @Test
  fun galaxyZFold8TabletopPostureEmitsHorizontalDivision() {
    // Landscape half-opened: 2448 x 1848 px @ density 3.0 -> 816 x 616 dp
    val metrics = FoldableLayoutGeometry.buildMetricsMap(
      viewBoundsInWindowPx = RectPx(0, 0, 2448, 1848),
      density = 3.0f,
      safeAreaPx = SafeAreaPx(top = 0, bottom = 0, left = 0, right = 0),
      foldingFeatures = listOf(
        FoldingFeatureSnapshot(
          boundsInWindowPx = RectPx(0, 912, 2448, 936),
          orientation = FoldingOrientation.HORIZONTAL,
          state = FoldingState.HALF_OPENED,
          isSeparating = true,
          isOccludingFull = false
        )
      ),
      latchedHasHinge = true
    )

    assertEquals("tabletop", metrics["posture"])
    assertEquals("regular", metrics["horizontalSizeClass"])

    @Suppress("UNCHECKED_CAST")
    val regions = metrics["reservedRegions"] as List<Map<String, Any>>
    assertEquals(1, regions.size)
    assertEquals("division", regions[0]["kind"])
    assertEquals(304.0, regions[0]["y"])
    assertEquals(816.0, regions[0]["width"])
    assertEquals(8.0, regions[0]["height"])
  }

  @Test
  fun galaxyZFold8UltraTallCoverStaysCompactWithLatchedHinge() {
    // Fold 8 Ultra tall cover: 1080 x 2520 px @ density 2.625 -> ~411.4 x 960 dp
    val metrics = FoldableLayoutGeometry.buildMetricsMap(
      viewBoundsInWindowPx = RectPx(0, 0, 1080, 2520),
      density = 2.625f,
      safeAreaPx = SafeAreaPx(top = 84, bottom = 42, left = 0, right = 0),
      foldingFeatures = emptyList(),
      latchedHasHinge = true
    )

    assertEquals("compact", metrics["horizontalSizeClass"])
    assertEquals("flat", metrics["posture"])
    assertEquals(true, metrics["hasHinge"])
    assertEquals(false, metrics["foldInWindow"])
    @Suppress("UNCHECKED_CAST")
    val regions = metrics["reservedRegions"] as List<Map<String, Any>>
    assertTrue(regions.isEmpty())
  }

  @Test
  fun galaxyZFoldFlatUnfoldedEmitsCreaseRegionWithoutChangingPosture() {
    // Unfolded flat Z Fold: 2106 x 2106 px @ density 2.5 -> 842.4 x 842.4 dp, soft 0px crease at x=1053
    val metrics = FoldableLayoutGeometry.buildMetricsMap(
      viewBoundsInWindowPx = RectPx(0, 0, 2106, 2106),
      density = 2.5f,
      safeAreaPx = SafeAreaPx(top = 60, bottom = 36, left = 0, right = 0),
      foldingFeatures = listOf(
        FoldingFeatureSnapshot(
          boundsInWindowPx = RectPx(1053, 0, 1053, 2106),
          orientation = FoldingOrientation.VERTICAL,
          state = FoldingState.FLAT,
          isSeparating = false,
          isOccludingFull = false
        )
      ),
      latchedHasHinge = false
    )

    assertEquals("flat", metrics["posture"])
    assertEquals(true, metrics["hasHinge"])
    assertEquals(true, metrics["foldInWindow"])
    assertEquals("regular", metrics["horizontalSizeClass"])

    @Suppress("UNCHECKED_CAST")
    val regions = metrics["reservedRegions"] as List<Map<String, Any>>
    assertEquals(1, regions.size)
    assertEquals("crease", regions[0]["kind"])
    assertEquals(421.2, regions[0]["x"] as Double, 0.01)
    assertEquals(0.0, regions[0]["width"] as Double, 0.01)
    assertEquals(842.4, regions[0]["height"] as Double, 0.01)
  }
}
