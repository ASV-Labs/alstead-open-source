package com.asaltyvet.alstead.wear

import androidx.wear.protolayout.ActionBuilders
import androidx.wear.protolayout.ColorBuilders.argb
import androidx.wear.protolayout.DimensionBuilders.dp
import androidx.wear.protolayout.DimensionBuilders.expand
import androidx.wear.protolayout.DimensionBuilders.wrap
import androidx.wear.protolayout.LayoutElementBuilders
import androidx.wear.protolayout.ModifiersBuilders
import androidx.wear.protolayout.ResourceBuilders
import androidx.wear.protolayout.TimelineBuilders
import androidx.wear.protolayout.material.ChipColors
import androidx.wear.protolayout.material.CompactChip
import androidx.wear.protolayout.material.Text
import androidx.wear.protolayout.material.Typography
import androidx.wear.protolayout.material.layouts.PrimaryLayout
import androidx.wear.tiles.RequestBuilders
import androidx.wear.tiles.TileBuilders
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/**
 * Pure `#000000` OLED Wear OS Tile featuring the glowing Agent avatar, live
 * pinned project identity + status light, and 1-tap Speak / Switch controls.
 */
class AlsteadTalkTileService : TileService() {
  override fun onTileRequest(
    requestParams: RequestBuilders.TileRequest
  ): ListenableFuture<TileBuilders.Tile> {
    WatchAmbientStore.hydrate(this)
    val snapshot = WatchAmbientStore.state.value
    val active = snapshot.activeProject
    val mood = snapshot.effectiveMood
    val projectName = active?.projectTitle
      ?: if (!snapshot.pinnedProjectKey.isNullOrBlank()) "Offline" else "No project"
    val statusWord = when {
      active == null -> "Tap to open"
      snapshot.hasUnreadReply -> "New reply"
      mood == AgentMood.WORKING -> "Working"
      mood == AgentMood.THINKING -> "Thinking"
      mood == AgentMood.WAITING -> "Needs you"
      mood == AgentMood.FAILED -> "Issue"
      mood == AgentMood.DONE -> "Done"
      else -> active.statusWord
    }
    val statusColor = when {
      snapshot.hasUnreadReply -> 0xFF38BDF8.toInt()
      mood == AgentMood.WORKING || mood == AgentMood.LISTENING -> 0xFF38BDF8.toInt()
      mood == AgentMood.WAITING -> 0xFFF59E0B.toInt()
      mood == AgentMood.FAILED -> 0xFFEF4444.toInt()
      mood == AgentMood.DONE -> 0xFF22C55E.toInt()
      else -> 0xFFA78BFA.toInt()
    }

    val openCompanionClickable = ModifiersBuilders.Clickable.Builder()
      .setId("open_agent")
      .setOnClick(
        ActionBuilders.LaunchAction.Builder()
          .setAndroidActivity(
            ActionBuilders.AndroidActivity.Builder()
              .setPackageName(packageName)
              .setClassName(MainActivity::class.java.name)
              .build()
          )
          .build()
      )
      .build()

    val speakClickable = ModifiersBuilders.Clickable.Builder()
      .setId("speak_now")
      .setOnClick(
        ActionBuilders.LaunchAction.Builder()
          .setAndroidActivity(
            ActionBuilders.AndroidActivity.Builder()
              .setPackageName(packageName)
              .setClassName(MainActivity::class.java.name)
              .addKeyToExtraMapping(
                MainActivity.EXTRA_AUTO_LISTEN,
                ActionBuilders.booleanExtra(true)
              )
              .build()
          )
          .build()
      )
      .build()

    val switchClickable = ModifiersBuilders.Clickable.Builder()
      .setId("switch_project")
      .setOnClick(
        ActionBuilders.LaunchAction.Builder()
          .setAndroidActivity(
            ActionBuilders.AndroidActivity.Builder()
              .setPackageName(packageName)
              .setClassName(MainActivity::class.java.name)
              .addKeyToExtraMapping(
                MainActivity.EXTRA_OPEN_PICKER,
                ActionBuilders.booleanExtra(true)
              )
              .build()
          )
          .build()
      )
      .build()

    val header = LayoutElementBuilders.Column.Builder()
      .setWidth(wrap())
      .setHeight(wrap())
      .addContent(
        Text.Builder(this, projectName)
          .setTypography(Typography.TYPOGRAPHY_TITLE3)
          .setColor(argb(0xFFF8FAFC.toInt()))
          .setMaxLines(1)
          .setOverflow(LayoutElementBuilders.TEXT_OVERFLOW_ELLIPSIZE)
          .build()
      )
      .addContent(
        Text.Builder(this, "● $statusWord")
          .setTypography(Typography.TYPOGRAPHY_CAPTION2)
          .setColor(argb(statusColor))
          .setMaxLines(1)
          .setOverflow(LayoutElementBuilders.TEXT_OVERFLOW_ELLIPSIZE)
          .build()
      )
      .build()

    val agentAvatar = LayoutElementBuilders.Box.Builder()
      .setWidth(dp(58f))
      .setHeight(dp(58f))
      .setModifiers(
        ModifiersBuilders.Modifiers.Builder()
          .setBackground(
            ModifiersBuilders.Background.Builder()
              .setColor(argb(0xFF0B0E16.toInt()))
              .setCorner(ModifiersBuilders.Corner.Builder().setRadius(dp(29f)).build())
              .build()
          )
          .setBorder(
            ModifiersBuilders.Border.Builder()
              .setWidth(dp(1.5f))
              .setColor(argb(statusColor))
              .build()
          )
          .setSemantics(
            ModifiersBuilders.Semantics.Builder()
              .setContentDescription("Open Agent")
              .build()
          )
          .setClickable(openCompanionClickable)
          .build()
      )
      .addContent(
        LayoutElementBuilders.Image.Builder()
          .setResourceId(RES_AGENT_AVATAR)
          .setWidth(dp(50f))
          .setHeight(dp(50f))
          .build()
      )
      .build()

    val speakPill = LayoutElementBuilders.Box.Builder()
      .setWidth(dp(90f))
      .setHeight(dp(48f))
      .setModifiers(
        ModifiersBuilders.Modifiers.Builder()
          .setBackground(
            ModifiersBuilders.Background.Builder()
              .setColor(argb(0xFF161A26.toInt()))
              .setCorner(ModifiersBuilders.Corner.Builder().setRadius(dp(24f)).build())
              .build()
          )
          .setBorder(
            ModifiersBuilders.Border.Builder()
              .setWidth(dp(1f))
              .setColor(argb(0xFF38BDF8.toInt()))
              .build()
          )
          .setSemantics(
            ModifiersBuilders.Semantics.Builder()
              .setContentDescription("Speak to Agent")
              .build()
          )
          .setClickable(speakClickable)
          .build()
      )
      .addContent(
        Text.Builder(this, "Speak")
          .setTypography(Typography.TYPOGRAPHY_BUTTON)
          .setColor(argb(0xFFF8FAFC.toInt()))
          .build()
      )
      .build()

    val centerRow = LayoutElementBuilders.Row.Builder()
      .setWidth(wrap())
      .setHeight(wrap())
      .setVerticalAlignment(LayoutElementBuilders.VERTICAL_ALIGN_CENTER)
      .addContent(agentAvatar)
      .addContent(
        LayoutElementBuilders.Spacer.Builder().setWidth(dp(10f)).build()
      )
      .addContent(speakPill)
      .build()

    val switchChip = CompactChip.Builder(this, "Projects", switchClickable, requestParams.deviceConfiguration)
      .setChipColors(ChipColors(argb(0xFF161A24.toInt()), argb(0xFFE2E8F0.toInt())))
      .build()

    val layout = LayoutElementBuilders.Box.Builder()
      .setWidth(expand())
      .setHeight(expand())
      .setModifiers(
        ModifiersBuilders.Modifiers.Builder()
          .setBackground(
            ModifiersBuilders.Background.Builder()
              .setColor(argb(0xFF000000.toInt()))
              .build()
          )
          .build()
      )
      .addContent(
        PrimaryLayout.Builder(requestParams.deviceConfiguration)
          .setPrimaryLabelTextContent(header)
          .setContent(centerRow)
          .setPrimaryChipContent(switchChip)
          .build()
      )
      .build()

    val timeline = TimelineBuilders.Timeline.Builder()
      .addTimelineEntry(
        TimelineBuilders.TimelineEntry.Builder()
          .setLayout(LayoutElementBuilders.Layout.Builder().setRoot(layout).build())
          .build()
      )
      .build()

    return Futures.immediateFuture(
      TileBuilders.Tile.Builder()
        .setResourcesVersion(RESOURCES_VERSION)
        .setTileTimeline(timeline)
        .setFreshnessIntervalMillis(60_000L)
        .build()
    )
  }

  override fun onTileResourcesRequest(
    requestParams: RequestBuilders.ResourcesRequest
  ): ListenableFuture<ResourceBuilders.Resources> {
    val avatarRes = ResourceBuilders.ImageResource.Builder()
      .setAndroidResourceByResId(
        ResourceBuilders.AndroidImageResourceByResId.Builder()
          .setResourceId(R.drawable.alstead_agent_mini)
          .build()
      )
      .build()
    return Futures.immediateFuture(
      ResourceBuilders.Resources.Builder()
        .setVersion(RESOURCES_VERSION)
        .addIdToImageMapping(RES_AGENT_AVATAR, avatarRes)
        .build()
    )
  }

  companion object {
    private const val RESOURCES_VERSION = "3"
    private const val RES_AGENT_AVATAR = "alstead_agent_mini"
  }
}
