package com.asaltyvet.alstead.wear

import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.wear.tiles.TileService
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import com.asaltyvet.alstead.wear.WatchAmbientStore.optNonBlankString
import com.asaltyvet.alstead.wear.WatchAmbientStore.optNullableString
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import kotlinx.coroutines.tasks.await
import org.json.JSONObject
import java.nio.charset.StandardCharsets

object WearPaths {
  const val AMBIENT_STATE = "/alstead/ambient_state"
  const val REQUEST_SYNC = "/alstead/request_sync"
  const val VOICE_PROMPT = "/alstead/voice_prompt"
  const val PROMPT_ACK = "/alstead/prompt_ack"
  const val AGENT_REPLY = "/alstead/agent_reply"
}

object WatchPhoneMessenger {
  suspend fun sendVoicePrompt(context: Context, payloadJson: String): Result<Int> {
    return runCatching {
      val nodes = Wearable.getNodeClient(context).connectedNodes.await()
      if (nodes.isEmpty()) {
        error("Phone not reachable. Open Alstead on your phone.")
      }
      val bytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
      val messageClient = Wearable.getMessageClient(context)
      for (node in nodes) {
        messageClient.sendMessage(node.id, WearPaths.VOICE_PROMPT, bytes).await()
      }
      nodes.size
    }
  }

  suspend fun requestSyncFromPhone(context: Context): Result<Int> {
    return runCatching {
      val nodes = Wearable.getNodeClient(context).connectedNodes.await()
      val messageClient = Wearable.getMessageClient(context)
      val payload = ByteArray(0)
      for (node in nodes) {
        messageClient.sendMessage(node.id, WearPaths.REQUEST_SYNC, payload).await()
      }
      nodes.size
    }
  }

  suspend fun pullLatestAmbientState(context: Context) {
    runCatching {
      val items = Wearable.getDataClient(context).dataItems.await()
      try {
        var newestJson: String? = null
        var newestUpdatedAt = Long.MIN_VALUE
        for (item in items) {
          if (item.uri.path == WearPaths.AMBIENT_STATE) {
            val dataMap = DataMapItem.fromDataItem(item).dataMap
            val json = dataMap.getString("state_json")
            if (!json.isNullOrBlank()) {
              val updatedAt = dataMap.getLong("updated_at", 0L)
              if (newestJson == null || updatedAt >= newestUpdatedAt) {
                newestJson = json
                newestUpdatedAt = updatedAt
              }
            }
          }
        }
        if (newestJson != null) {
          WatchAmbientStore.saveAmbientStateJson(context, newestJson)
        }
      } finally {
        items.release()
      }
    }
  }

  fun refreshWatchSurfaces(context: Context) {
    runCatching {
      TileService.getUpdater(context).requestUpdate(AlsteadTalkTileService::class.java)
    }
    runCatching {
      ComplicationDataSourceUpdateRequester.create(
        context,
        ComponentName(context, AlsteadComplicationService::class.java)
      ).requestUpdateAll()
    }
  }

  fun buzz(context: Context, doubleTap: Boolean = false) {
    runCatching {
      val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        context.getSystemService(VibratorManager::class.java)?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        context.getSystemService(Vibrator::class.java)
      } ?: return
      val effect = if (doubleTap) {
        VibrationEffect.createWaveform(longArrayOf(0, 60, 80, 90), -1)
      } else {
        VibrationEffect.createOneShot(55, VibrationEffect.DEFAULT_AMPLITUDE)
      }
      vibrator.vibrate(effect)
    }
  }
}

class WatchDataLayerListenerService : WearableListenerService() {
  override fun onDataChanged(dataEvents: DataEventBuffer) {
    for (event in dataEvents) {
      if (event.type == DataEvent.TYPE_CHANGED && event.dataItem.uri.path == WearPaths.AMBIENT_STATE) {
        val stateJson = DataMapItem.fromDataItem(event.dataItem).dataMap.getString("state_json")
        if (!stateJson.isNullOrBlank()) {
          WatchAmbientStore.saveAmbientStateJson(this, stateJson)
          WatchPhoneMessenger.refreshWatchSurfaces(this)
        }
      }
    }
  }

  override fun onMessageReceived(messageEvent: MessageEvent) {
    val text = String(messageEvent.data, StandardCharsets.UTF_8)
    when (messageEvent.path) {
      WearPaths.PROMPT_ACK -> {
        WatchAmbientStore.hydrate(this)
        val obj = runCatching { JSONObject(text) }.getOrNull()
        val clientMessageId = obj?.optNullableString("clientMessageId")
        val status = obj?.optNonBlankString("status", "sent") ?: "sent"
        val code = obj?.optNullableString("code")
        val project = obj?.optNonBlankString("projectTitle", "Alstead") ?: "Alstead"
        val detail = obj?.optNullableString("detail")
        val statusLine = detail ?: when {
          code == "TARGET_OFFLINE" -> "Selected computer is offline — nothing was sent."
          status == "sent" -> "Working on $project"
          status == "queued" -> "Tap notification on phone to send"
          else -> "Could not reach $project"
        }
        val mood = when (status) {
          "sent" -> AgentMood.WORKING
          "queued" -> AgentMood.WAITING
          else -> AgentMood.FAILED
        }
        val applied = WatchAmbientStore.applyPromptAckIfNotReplied(
          clientMessageId = clientMessageId,
          statusLine = statusLine,
          mood = mood
        )
        if (applied) {
          WatchPhoneMessenger.buzz(this, doubleTap = false)
        }
      }
      WearPaths.AGENT_REPLY -> {
        val obj = runCatching { JSONObject(text) }.getOrNull()
        val clientMessageId = obj?.optNullableString("clientMessageId")
        val reply = WatchAmbientStore.parseReply(text)
        if (reply != null) {
          WatchAmbientStore.recordAndSaveReply(this, clientMessageId, reply)
          WatchPhoneMessenger.buzz(this, doubleTap = true)
          WatchPhoneMessenger.refreshWatchSurfaces(this)
        }
      }
      else -> super.onMessageReceived(messageEvent)
    }
  }
}
