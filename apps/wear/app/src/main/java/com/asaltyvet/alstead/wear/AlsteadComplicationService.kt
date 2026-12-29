package com.asaltyvet.alstead.wear

import android.app.PendingIntent
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.ComplicationData
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.LongTextComplicationData
import androidx.wear.watchface.complications.data.MonochromaticImage
import androidx.wear.watchface.complications.data.PlainComplicationText
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.data.SmallImage
import androidx.wear.watchface.complications.data.SmallImageComplicationData
import androidx.wear.watchface.complications.data.SmallImageType
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import androidx.wear.watchface.complications.datasource.SuspendingComplicationDataSourceService

class AlsteadComplicationService : SuspendingComplicationDataSourceService() {
  override fun getPreviewData(type: ComplicationType): ComplicationData? {
    return buildData(
      type = type,
      shortStatus = "Working",
      longStatus = "Working",
      project = "Alstead",
      detail = "Agent active · Tap to talk"
    )
  }

  override suspend fun onComplicationRequest(request: ComplicationRequest): ComplicationData? {
    WatchAmbientStore.hydrate(this)
    val snapshot = WatchAmbientStore.state.value
    val active = snapshot.activeProject
    val mood = snapshot.effectiveMood
    val project = active?.projectTitle
      ?: if (!snapshot.pinnedProjectKey.isNullOrBlank()) "Offline" else "Alstead"

    val shortStatus = when {
      snapshot.hasUnreadReply -> "Reply"
      mood == AgentMood.WORKING -> "Working"
      mood == AgentMood.THINKING -> "Think"
      mood == AgentMood.WAITING -> "Input"
      mood == AgentMood.FAILED -> "Issue"
      mood == AgentMood.DONE -> "Done"
      else -> active?.statusWord ?: "Talk"
    }
    val longStatus = when {
      snapshot.hasUnreadReply -> "New reply"
      mood == AgentMood.WORKING -> "Working"
      mood == AgentMood.THINKING -> "Thinking"
      mood == AgentMood.WAITING -> "Needs you"
      mood == AgentMood.FAILED -> "Issue"
      mood == AgentMood.DONE -> "Done"
      else -> active?.statusWord ?: "Ready"
    }
    val detail = when {
      snapshot.hasUnreadReply && snapshot.lastReply != null -> snapshot.lastReply.replyText.take(36)
      !active?.activeThreadTitle.isNullOrBlank() -> active!!.activeThreadTitle!!
      !active?.subtitle.isNullOrBlank() -> active!!.subtitle
      snapshot.lastReply != null -> snapshot.lastReply.replyText.take(36)
      else -> "Tap to talk to Agent"
    }

    return buildData(
      type = request.complicationType,
      shortStatus = shortStatus,
      longStatus = longStatus,
      project = project,
      detail = detail
    )
  }

  private fun buildData(
    type: ComplicationType,
    shortStatus: String,
    longStatus: String,
    project: String,
    detail: String
  ): ComplicationData? {
    val tapIntent = Intent(this, MainActivity::class.java).apply {
      putExtra(MainActivity.EXTRA_AUTO_LISTEN, true)
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val tapAction = PendingIntent.getActivity(
      this,
      4401,
      tapIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val icon = Icon.createWithResource(this, R.drawable.ic_alstead_watch)
    val desc = PlainComplicationText.Builder("Talk to Agent in $project").build()

    return when (type) {
      ComplicationType.SHORT_TEXT -> ShortTextComplicationData.Builder(
        text = PlainComplicationText.Builder(shortStatus).build(),
        contentDescription = desc
      )
        .setTitle(PlainComplicationText.Builder(project.take(10)).build())
        .setMonochromaticImage(MonochromaticImage.Builder(icon).build())
        .setTapAction(tapAction)
        .build()

      ComplicationType.LONG_TEXT -> LongTextComplicationData.Builder(
        text = PlainComplicationText.Builder(detail).build(),
        contentDescription = desc
      )
        .setTitle(PlainComplicationText.Builder("$project · $longStatus").build())
        .setMonochromaticImage(MonochromaticImage.Builder(icon).build())
        .setTapAction(tapAction)
        .build()

      ComplicationType.SMALL_IMAGE -> SmallImageComplicationData.Builder(
        smallImage = SmallImage.Builder(icon, SmallImageType.ICON).build(),
        contentDescription = desc
      )
        .setTapAction(tapAction)
        .build()

      else -> null
    }
  }
}
