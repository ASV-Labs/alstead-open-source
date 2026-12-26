package expo.modules.t3nativecontrols

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ActivityInfo
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

class T3LayoutMetricsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3LayoutMetrics")
    View(T3LayoutMetricsView::class) {
      Events("onMetricsChange")
    }
  }
}

/**
 * Observes Jetpack WindowManager `WindowLayoutInfo` (`FoldingFeature`) and
 * view geometry on Android foldables (Galaxy Z Fold 8, Fold 8 Ultra, etc.) and
 * emits the same `NativeLayoutMetrics` payload as iOS's `T3LayoutMetricsView`.
 */
class T3LayoutMetricsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onMetricsChange by EventDispatcher()
  private var scope: CoroutineScope? = null
  private var windowInfoJob: Job? = null
  private var latestFeatures: List<FoldingFeatureSnapshot> = emptyList()
  private var latchedHasHinge: Boolean = false
  private var lastEmitted: Map<String, Any>? = null

  init {
    isClickable = false
    isFocusable = false
    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      publishMetrics(insets)
      insets
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    lastEmitted = null
    startObservingWindowInfo()
    ViewCompat.requestApplyInsets(this)
    publishMetrics(ViewCompat.getRootWindowInsets(this))
  }

  override fun onDetachedFromWindow() {
    windowInfoJob?.cancel()
    windowInfoJob = null
    scope?.cancel()
    scope = null
    super.onDetachedFromWindow()
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    publishMetrics(ViewCompat.getRootWindowInsets(this))
  }

  private fun findActivity(): Activity? {
    var activity = appContext.currentActivity
    var current: Context? = context
    while (activity == null && current is ContextWrapper) {
      if (current is Activity) {
        activity = current
      } else {
        current = current.baseContext
      }
    }
    return activity
  }

  private fun startObservingWindowInfo() {
    windowInfoJob?.cancel()
    scope?.cancel()
    val activity = findActivity() ?: return
    val nextScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    scope = nextScope
    val tracker = WindowInfoTracker.getOrCreate(activity)
    windowInfoJob = nextScope.launch {
      tracker.windowLayoutInfo(activity).collectLatest { layoutInfo ->
        val snapshots = layoutInfo.displayFeatures
          .filterIsInstance<FoldingFeature>()
          .map { feature ->
            FoldingFeatureSnapshot(
              boundsInWindowPx = RectPx(
                left = feature.bounds.left,
                top = feature.bounds.top,
                right = feature.bounds.right,
                bottom = feature.bounds.bottom
              ),
              orientation = if (feature.orientation == FoldingFeature.Orientation.HORIZONTAL) {
                FoldingOrientation.HORIZONTAL
              } else {
                FoldingOrientation.VERTICAL
              },
              state = if (feature.state == FoldingFeature.State.HALF_OPENED) {
                FoldingState.HALF_OPENED
              } else {
                FoldingState.FLAT
              },
              isSeparating = feature.isSeparating,
              isOccludingFull = feature.occlusionType == FoldingFeature.OcclusionType.FULL
            )
          }
        if (snapshots.isNotEmpty()) {
          latchedHasHinge = true
        }
        latestFeatures = snapshots
        publishMetrics(ViewCompat.getRootWindowInsets(this@T3LayoutMetricsView))
      }
    }
  }

  private fun publishMetrics(rootInsets: WindowInsetsCompat?) {
    if (!isAttachedToWindow || width <= 0 || height <= 0) return

    val location = IntArray(2)
    getLocationInWindow(location)
    val viewRect = RectPx(
      left = location[0],
      top = location[1],
      right = location[0] + width,
      bottom = location[1] + height
    )

    val systemBars = rootInsets?.getInsets(
      WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
    )
    val safeArea = SafeAreaPx(
      top = systemBars?.top ?: 0,
      bottom = systemBars?.bottom ?: 0,
      left = systemBars?.left ?: 0,
      right = systemBars?.right ?: 0
    )

    val metrics = FoldableLayoutGeometry.buildMetricsMap(
      viewBoundsInWindowPx = viewRect,
      density = resources.displayMetrics.density,
      safeAreaPx = safeArea,
      foldingFeatures = latestFeatures,
      latchedHasHinge = latchedHasHinge
    )

    updateActivityOrientation(metrics)

    if (metrics == lastEmitted) return
    lastEmitted = metrics
    onMetricsChange(metrics)
  }

  private fun updateActivityOrientation(metrics: Map<String, Any>) {
    val activity = findActivity()
    val decorView = activity?.window?.decorView
    val isRootWindowObserver =
      decorView != null &&
        abs(width - decorView.width) <= 4 &&
        height >= (decorView.height * 0.75).toInt()
    if (activity != null && isRootWindowObserver) {
      val hasHinge = metrics["hasHinge"] as? Boolean == true
      val foldInWindow = metrics["foldInWindow"] as? Boolean == true
      val isRegular = metrics["horizontalSizeClass"] == "regular"
      val desiredOrientation =
        if (foldInWindow || (hasHinge && isRegular)) {
          ActivityInfo.SCREEN_ORIENTATION_USER
        } else {
          ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
      if (activity.requestedOrientation != desiredOrientation) {
        activity.requestedOrientation = desiredOrientation
      }
    }
  }
}
