package expo.modules.t3voiceambient

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * Modern Alstead-styled bottom sheet project picker shown when placing a
 * "Talk to Alstead" widget or tapping its "Switch" pill on the home screen.
 */
class ProjectTalkWidgetConfigActivity : Activity() {
  private var appWidgetId = AppWidgetManager.INVALID_APPWIDGET_ID

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setResult(RESULT_CANCELED)

    appWidgetId = intent?.extras?.getInt(
      AppWidgetManager.EXTRA_APPWIDGET_ID,
      AppWidgetManager.INVALID_APPWIDGET_ID
    ) ?: AppWidgetManager.INVALID_APPWIDGET_ID

    if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
      finish()
      return
    }

    val projects = AmbientWidgetStore.parseProjects(AmbientWidgetStore.readAmbientStateJson(this))
    val currentPin = AmbientWidgetStore.getWidgetPinnedProjectKey(this, appWidgetId)

    setContentView(buildPickerRootView(projects, currentPin))
  }

  private fun buildPickerRootView(
    projects: List<AmbientProjectItem>,
    currentPin: String?
  ): View {
    val root = FrameLayout(this).apply {
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      setBackgroundColor(Color.TRANSPARENT)
      isClickable = true
      setOnClickListener { finish() }
    }

    val displayMetrics = resources.displayMetrics
    val maxSheetWidth = minOf(displayMetrics.widthPixels - dp(24), dp(520))
    val maxListHeight = (displayMetrics.heightPixels * 0.54f).toInt()
    val sheet = buildSheetContainer(maxSheetWidth)
    applySheetInsets(root, sheet)

    sheet.addView(buildGrabber())
    sheet.addView(buildHeaderRow(projects, currentPin))
    sheet.addView(buildSubtitleText(projects.isEmpty()))
    sheet.addView(
      if (projects.isEmpty()) {
        buildOpenAppButton()
      } else {
        buildProjectScrollList(projects, currentPin, maxListHeight)
      }
    )
    sheet.addView(buildCancelButton())

    root.addView(sheet)
    return root
  }

  private fun buildSheetContainer(maxSheetWidth: Int): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    setBackgroundResource(R.drawable.widget_picker_sheet_bg)
    setPadding(dp(18), dp(12), dp(18), dp(18))
    elevation = dp(16).toFloat()
    isClickable = true
    layoutParams = FrameLayout.LayoutParams(
      maxSheetWidth,
      ViewGroup.LayoutParams.WRAP_CONTENT,
      Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
    )
  }

  private fun applySheetInsets(root: FrameLayout, sheet: LinearLayout) {
    // Apply system bar insets so the sheet clears Samsung 3-button nav bars,
    // gesture bars, and status bars cleanly on every Android version.
    root.setOnApplyWindowInsetsListener { _, insets ->
      val topInset: Int
      val bottomInset: Int
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val sys = insets.getInsets(WindowInsets.Type.systemBars())
        topInset = sys.top
        bottomInset = sys.bottom
      } else {
        @Suppress("DEPRECATION")
        topInset = insets.systemWindowInsetTop
        @Suppress("DEPRECATION")
        bottomInset = insets.systemWindowInsetBottom
      }
      val lp = sheet.layoutParams as FrameLayout.LayoutParams
      lp.topMargin = topInset + dp(24)
      lp.bottomMargin = bottomInset + dp(14)
      sheet.layoutParams = lp
      insets
    }
  }

  private fun buildGrabber(): View = View(this).apply {
    background = GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dp(999).toFloat()
      setColor(Color.parseColor("#353C4B"))
    }
    layoutParams = LinearLayout.LayoutParams(dp(38), dp(4)).apply {
      gravity = Gravity.CENTER_HORIZONTAL
      bottomMargin = dp(14)
    }
  }

  private fun buildHeaderRow(
    projects: List<AmbientProjectItem>,
    currentPin: String?
  ): View {
    val headerRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        bottomMargin = dp(4)
      }
    }

    val titleText = TextView(this).apply {
      text = if (currentPin.isNullOrBlank()) "Pin to project" else "Switch project"
      setTextColor(Color.parseColor("#F8FAFC"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 19f)
      setTypeface(Typeface.DEFAULT_BOLD)
      layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
    }
    headerRow.addView(titleText)

    if (projects.isNotEmpty()) {
      val countPill = TextView(this).apply {
        text = if (projects.size == 1) "1 project" else "${projects.size} projects"
        setTextColor(Color.parseColor("#94A3B8"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
        setTypeface(Typeface.DEFAULT_BOLD)
        setBackgroundResource(R.drawable.widget_talk_chip_bg)
        setPadding(dp(10), dp(4), dp(10), dp(4))
      }
      headerRow.addView(countPill)
    }
    return headerRow
  }

  private fun buildSubtitleText(isEmpty: Boolean): View = TextView(this).apply {
    text = if (isEmpty) {
      "Open Alstead and connect a computer to sync your projects for 1-tap voice."
    } else {
      "Choose which project this widget speaks to."
    }
    setTextColor(Color.parseColor("#94A3B8"))
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
    layoutParams = LinearLayout.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      ViewGroup.LayoutParams.WRAP_CONTENT
    ).apply {
      bottomMargin = dp(14)
    }
  }

  private fun buildOpenAppButton(): View = TextView(this).apply {
    text = "Open Alstead"
    gravity = Gravity.CENTER
    setTextColor(Color.parseColor("#0D0F14"))
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
    setTypeface(Typeface.DEFAULT_BOLD)
    setBackgroundResource(R.drawable.widget_picker_primary_bg)
    layoutParams = LinearLayout.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      dp(48)
    ).apply {
      bottomMargin = dp(10)
    }
    setOnClickListener {
      packageManager.getLaunchIntentForPackage(packageName)?.let { launchIntent ->
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        startActivity(launchIntent)
      }
      confirmAndFinish(null)
    }
  }

  private fun buildProjectScrollList(
    projects: List<AmbientProjectItem>,
    currentPin: String?,
    maxListHeight: Int
  ): View {
    val listContainer = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      )
    }
    projects.forEachIndexed { index, project ->
      val isPinned = project.key == currentPin
      listContainer.addView(buildProjectRow(project, isPinned, index == projects.lastIndex))
    }

    return object : ScrollView(this) {
      override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val boundedHeightSpec = MeasureSpec.makeMeasureSpec(maxListHeight, MeasureSpec.AT_MOST)
        super.onMeasure(widthMeasureSpec, boundedHeightSpec)
      }
    }.apply {
      isVerticalScrollBarEnabled = true
      overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        bottomMargin = dp(14)
      }
      addView(listContainer)
    }
  }

  private fun buildCancelButton(): View = TextView(this).apply {
    text = "Cancel"
    gravity = Gravity.CENTER
    setTextColor(Color.parseColor("#E2E8F0"))
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
    setTypeface(Typeface.DEFAULT_BOLD)
    setBackgroundResource(R.drawable.widget_picker_cancel_bg)
    layoutParams = LinearLayout.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      dp(48)
    )
    setOnClickListener { finish() }
  }

  private fun buildProjectRow(
    project: AmbientProjectItem,
    isPinned: Boolean,
    isLast: Boolean
  ): View {
    val rowBg = if (isPinned) {
      R.drawable.widget_picker_row_selected_bg
    } else {
      R.drawable.widget_picker_row_bg
    }
    val row = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setBackgroundResource(rowBg)
      setPadding(dp(14), dp(13), dp(14), dp(13))
      minimumHeight = dp(58)
      isClickable = true
      isFocusable = true
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        if (!isLast) bottomMargin = dp(8)
      }
      setOnClickListener { confirmAndFinish(project.key) }
    }

    row.addView(buildStatusDot(project.statusTone))
    row.addView(buildProjectTextColumn(project))
    row.addView(buildTrailingIndicator(isPinned))
    return row
  }

  private fun buildStatusDot(statusTone: String): View = View(this).apply {
    background = GradientDrawable().apply {
      shape = GradientDrawable.OVAL
      setColor(AmbientWidgetStore.statusColorForTone(statusTone))
    }
    layoutParams = LinearLayout.LayoutParams(dp(10), dp(10)).apply {
      marginEnd = dp(12)
    }
  }

  private fun buildProjectTextColumn(project: AmbientProjectItem): View {
    val textColumn = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
        marginEnd = dp(10)
      }
    }

    val nameView = TextView(this).apply {
      text = project.projectTitle
      setTextColor(Color.parseColor("#F8FAFC"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      setTypeface(Typeface.DEFAULT_BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
    }
    textColumn.addView(nameView)

    val metaView = TextView(this).apply {
      text = "${project.computerLabel} · ${project.statusWord}"
      setTextColor(Color.parseColor("#94A3B8"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      ).apply {
        topMargin = dp(2)
      }
    }
    textColumn.addView(metaView)
    return textColumn
  }

  private fun buildTrailingIndicator(isPinned: Boolean): View = if (isPinned) {
    TextView(this).apply {
      text = "✓ Pinned"
      setTextColor(Color.parseColor("#60A5FA"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
      setTypeface(Typeface.DEFAULT_BOLD)
      setBackgroundResource(R.drawable.widget_picker_badge_pinned_bg)
      setPadding(dp(10), dp(5), dp(10), dp(5))
    }
  } else {
    TextView(this).apply {
      text = "›"
      setTextColor(Color.parseColor("#64748B"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
      setPadding(dp(4), 0, dp(2), 0)
    }
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics
    ).toInt()

  private fun confirmAndFinish(projectKey: String?) {
    if (projectKey != null) {
      AmbientWidgetStore.setWidgetPinnedProjectKey(this, appWidgetId, projectKey)
    }
    ProjectTalkWidgetProvider.updateWidget(
      this,
      AppWidgetManager.getInstance(this),
      appWidgetId
    )
    val result = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
    setResult(RESULT_OK, result)
    finish()
  }
}
