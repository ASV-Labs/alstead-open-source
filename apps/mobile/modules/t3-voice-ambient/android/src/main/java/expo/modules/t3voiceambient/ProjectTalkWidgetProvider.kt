package expo.modules.t3voiceambient

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.widget.RemoteViews

/**
 * Multi-instance Android Home Screen widget ("Talk to Alstead") for Android
 * devices. Each placed widget pins to any Workshop project, displays
 * its live status light + latest line, and launches instant voice dictation in 1 tap.
 */
class ProjectTalkWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray
  ) {
    for (appWidgetId in appWidgetIds) {
      updateWidget(context, appWidgetManager, appWidgetId)
    }
  }

  override fun onDeleted(context: Context, appWidgetIds: IntArray) {
    for (appWidgetId in appWidgetIds) {
      AmbientWidgetStore.clearWidgetPin(context, appWidgetId)
    }
  }

  companion object {
    fun refreshAll(context: Context) {
      runCatching {
        val manager = AppWidgetManager.getInstance(context)
        val component = ComponentName(context, ProjectTalkWidgetProvider::class.java)
        val ids = manager.getAppWidgetIds(component)
        for (id in ids) {
          runCatching { updateWidget(context, manager, id) }
        }
      }
    }

    fun updateWidget(
      context: Context,
      appWidgetManager: AppWidgetManager,
      appWidgetId: Int
    ) {
      val views = RemoteViews(context.packageName, R.layout.widget_project_talk)
      val scheme = AmbientWidgetStore.readScheme(context)
      val projects =
        AmbientWidgetStore.parseProjects(AmbientWidgetStore.readAmbientStateJson(context))
      val pinnedKey = AmbientWidgetStore.getWidgetPinnedProjectKey(context, appWidgetId)
      val project = AmbientWidgetStore.resolveProjectForWidget(projects, pinnedKey)

      if (project != null) {
        views.setTextViewText(R.id.widget_project_title, project.projectTitle)
        views.setTextViewText(R.id.widget_status_badge, "● ${project.statusWord}")
        views.setTextColor(
          R.id.widget_status_badge,
          AmbientWidgetStore.statusColorForTone(project.statusTone)
        )
        views.setTextViewText(R.id.widget_subtitle, project.subtitle)
        views.setTextViewText(R.id.widget_speak_label, "Speak to ${project.projectTitle}")

        val speakUri = Uri.Builder()
          .scheme(scheme)
          .authority("quick-voice")
          .appendQueryParameter("environmentId", project.environmentId)
          .appendQueryParameter("projectId", project.projectId)
          .appendQueryParameter("projectTitle", project.projectTitle)
          .apply {
            project.activeThreadId?.let { appendQueryParameter("threadId", it) }
          }
          .appendQueryParameter("autoListen", "1")
          .build()

        val speakPi = deepLinkPendingIntent(context, appWidgetId * 10 + 1, speakUri)
        views.setOnClickPendingIntent(R.id.widget_speak_button, speakPi)
        views.setOnClickPendingIntent(R.id.widget_speak_icon, speakPi)
        views.setOnClickPendingIntent(R.id.widget_speak_label, speakPi)

        val openUri = if (project.activeThreadId != null) {
          val encodedEnv = Uri.encode(project.environmentId)
          val encodedThread = Uri.encode(project.activeThreadId)
          Uri.parse("$scheme://threads/$encodedEnv/$encodedThread")
        } else {
          speakUri
        }
        views.setOnClickPendingIntent(
          R.id.widget_header,
          deepLinkPendingIntent(context, appWidgetId * 10 + 2, openUri)
        )
        views.setOnClickPendingIntent(
          R.id.widget_subtitle,
          deepLinkPendingIntent(context, appWidgetId * 10 + 3, openUri)
        )
      } else {
        views.setTextViewText(R.id.widget_project_title, "Alstead")
        views.setTextViewText(R.id.widget_status_badge, "● Connect")
        views.setTextColor(R.id.widget_status_badge, Color.parseColor("#8E8E93"))
        views.setTextViewText(
          R.id.widget_subtitle,
          "Open Alstead once to sync your projects for 1-tap voice"
        )
        views.setTextViewText(R.id.widget_speak_label, "Open Alstead")

        val launchUri = Uri.parse("$scheme://quick-voice?autoListen=1")
        val launchPi = deepLinkPendingIntent(context, appWidgetId * 10 + 1, launchUri)
        views.setOnClickPendingIntent(R.id.widget_speak_button, launchPi)
        views.setOnClickPendingIntent(R.id.widget_speak_icon, launchPi)
        views.setOnClickPendingIntent(R.id.widget_speak_label, launchPi)
        views.setOnClickPendingIntent(R.id.widget_header, launchPi)
        views.setOnClickPendingIntent(R.id.widget_subtitle, launchPi)
      }

      val switchIntent = Intent(context, ProjectTalkWidgetConfigActivity::class.java).apply {
        data = Uri.parse("alstead-widget://config/$appWidgetId")
        putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val switchPi = PendingIntent.getActivity(
        context,
        appWidgetId * 10 + 4,
        switchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      views.setOnClickPendingIntent(R.id.widget_switch_button, switchPi)

      appWidgetManager.updateAppWidget(appWidgetId, views)
    }

    internal fun buildMainDeepLinkIntent(context: Context, uri: Uri): Intent {
      val launchComponent = context.packageManager
        .getLaunchIntentForPackage(context.packageName)
        ?.component
      return Intent(Intent.ACTION_VIEW, uri).apply {
        setPackage(context.packageName)
        if (launchComponent != null) {
          component = launchComponent
        }
        addCategory(Intent.CATEGORY_DEFAULT)
        addCategory(Intent.CATEGORY_BROWSABLE)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_CLEAR_TOP or
          Intent.FLAG_ACTIVITY_SINGLE_TOP
      }
    }

    private fun deepLinkPendingIntent(
      context: Context,
      requestCode: Int,
      uri: Uri
    ): PendingIntent {
      val intent = buildMainDeepLinkIntent(context, uri)
      return PendingIntent.getActivity(
        context,
        requestCode,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }
  }
}
