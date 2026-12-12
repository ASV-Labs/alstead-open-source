package expo.modules.t3voiceambient

import android.app.Activity
import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle

/**
 * Instant native project picker shown when placing a "Talk to Alstead" widget
 * or tapping its "Switch" pill on the home screen.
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
    if (projects.isEmpty()) {
      AlertDialog.Builder(this)
        .setTitle("Talk to Alstead")
        .setMessage("Open Alstead and connect to a computer first, then tap Switch on the widget to pin your project.")
        .setPositiveButton("OK") { _, _ ->
          confirmAndFinish(null)
        }
        .setOnCancelListener { finish() }
        .show()
      return
    }

    val currentPin = AmbientWidgetStore.getWidgetPinnedProjectKey(this, appWidgetId)
    val labels = projects.map { project ->
      val prefix = if (project.key == currentPin) "✓ " else ""
      "$prefix${project.projectTitle} · ${project.statusWord} (${project.computerLabel})"
    }.toTypedArray()

    AlertDialog.Builder(this)
      .setTitle("Pin widget to project")
      .setItems(labels) { _, which ->
        confirmAndFinish(projects[which].key)
      }
      .setNegativeButton("Cancel") { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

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
