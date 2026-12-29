package expo.modules.t3voiceambient

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import expo.modules.t3voiceambient.AmbientWidgetStore.optNullableString
import org.json.JSONObject
import java.nio.charset.StandardCharsets

internal object WearDataLayerBridge {
  private const val TAG = "AlsteadWearBridge"
  const val PATH_AMBIENT_STATE = "/alstead/ambient_state"
  const val PATH_REQUEST_SYNC = "/alstead/request_sync"
  const val PATH_VOICE_PROMPT = "/alstead/voice_prompt"
  const val PATH_PROMPT_ACK = "/alstead/prompt_ack"
  const val PATH_AGENT_REPLY = "/alstead/agent_reply"

  @Volatile
  var livePromptListener: ((String) -> Boolean)? = null

  @Volatile
  var liveSyncRequestListener: (() -> Unit)? = null

  fun pushAmbientState(context: Context, stateJson: String) {
    runCatching {
      val request = PutDataMapRequest.create(PATH_AMBIENT_STATE).apply {
        dataMap.putString("state_json", stateJson)
        dataMap.putLong("updated_at", System.currentTimeMillis())
      }.asPutDataRequest().setUrgent()

      Wearable.getDataClient(context).putDataItem(request)
        .addOnFailureListener { err ->
          Log.w(TAG, "Failed to sync ambient state to Wear OS DataClient", err)
        }
    }.onFailure { err ->
      Log.w(TAG, "Wear OS DataClient unavailable", err)
    }
  }

  fun sendMessageToAllNodes(context: Context, path: String, payloadJson: String) {
    runCatching {
      val bytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
      val nodeClient = Wearable.getNodeClient(context)
      val messageClient = Wearable.getMessageClient(context)
      nodeClient.connectedNodes.addOnSuccessListener { nodes ->
        for (node in nodes) {
          messageClient.sendMessage(node.id, path, bytes)
            .addOnFailureListener { err ->
              Log.w(TAG, "Failed to send $path to watch node ${node.id}", err)
            }
        }
      }.addOnFailureListener { err ->
        Log.w(TAG, "Failed to enumerate connected watch nodes", err)
      }
    }.onFailure { err ->
      Log.w(TAG, "Wear OS MessageClient unavailable", err)
    }
  }
}

/**
 * Receives voice prompts and pull-sync requests from the paired Wear OS watch
 * over Google Play Services Wear OS Data Layer (Bluetooth/Wi-Fi, zero Tailscale).
 */
class AlsteadWearableListenerService : WearableListenerService() {
  override fun onMessageReceived(messageEvent: MessageEvent) {
    when (messageEvent.path) {
      WearDataLayerBridge.PATH_REQUEST_SYNC -> {
        val cached = AmbientWidgetStore.readAmbientStateJson(this)
        if (!cached.isNullOrBlank()) {
          WearDataLayerBridge.pushAmbientState(this, cached)
        }
        runCatching { WearDataLayerBridge.liveSyncRequestListener?.invoke() }
        return
      }
      WearDataLayerBridge.PATH_VOICE_PROMPT -> handleWatchVoicePrompt(messageEvent)
      else -> super.onMessageReceived(messageEvent)
    }
  }

  private fun handleWatchVoicePrompt(messageEvent: MessageEvent) {
    val payloadJson = String(messageEvent.data, StandardCharsets.UTF_8)
    val listener = WearDataLayerBridge.livePromptListener
    if (listener != null) {
      val deliveredLive = runCatching { listener(payloadJson) }.getOrDefault(false)
      if (deliveredLive) {
        return
      }
    }

    // Phone app is cold/backgrounded: queue the prompt and post an Android 15
    // BAL-compliant heads-up notification so 1 tap wakes Alstead and dispatches
    // immediately, while letting the watch know the prompt is safely queued.
    AmbientWidgetStore.enqueuePendingWatchPrompt(this, payloadJson)
    val parsed = runCatching { JSONObject(payloadJson) }.getOrNull()
    val clientMessageId = parsed?.optNullableString("clientMessageId").orEmpty()
    val transcript = parsed?.optNullableString("transcript")?.trim().orEmpty()
    val envId = parsed?.optNullableString("environmentId")
    val projectId = parsed?.optNullableString("projectId")
    val cachedProjects =
      AmbientWidgetStore.parseProjects(AmbientWidgetStore.readAmbientStateJson(this))
    val matchedProject = if (envId != null || projectId != null) {
      if (envId != null && projectId != null) {
        cachedProjects.firstOrNull { it.environmentId == envId && it.projectId == projectId }
      } else {
        null
      }
    } else {
      cachedProjects.firstOrNull()
    }
    val projectTitle = matchedProject?.projectTitle ?: "Alstead"

    val scheme = AmbientWidgetStore.readScheme(this)
    val uri = Uri.Builder()
      .scheme(scheme)
      .authority("quick-voice")
      .appendQueryParameter("source", "watch")
      .apply {
        envId?.let { appendQueryParameter("environmentId", it) }
        projectId?.let { appendQueryParameter("projectId", it) }
      }
      .build()

    val launchIntent = ProjectTalkWidgetProvider.buildMainDeepLinkIntent(this, uri)
    val pendingIntent = PendingIntent.getActivity(
      this,
      WATCH_PROMPT_NOTIFICATION_ID,
      launchIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val notified = postWatchPromptNotification(projectTitle, transcript, pendingIntent)

    val ackJson = JSONObject()
      .put("clientMessageId", clientMessageId)
      .put("status", "queued")
      .put("projectTitle", projectTitle)
      .put(
        "detail",
        if (notified) "Tap notification on phone to send" else "Open Alstead on phone to send"
      )
      .toString()
    WearDataLayerBridge.sendMessageToAllNodes(this, WearDataLayerBridge.PATH_PROMPT_ACK, ackJson)
  }

  private fun canPostNotifications(): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val granted = ContextCompat.checkSelfPermission(
        this,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
      if (!granted) return false
    }
    return NotificationManagerCompat.from(this).areNotificationsEnabled()
  }

  private fun postWatchPromptNotification(
    projectTitle: String,
    transcript: String,
    contentIntent: PendingIntent
  ): Boolean {
    val nm = if (canPostNotifications()) {
      getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    } else {
      Log.w(
        "AlsteadWearBridge",
        "POST_NOTIFICATIONS not granted; prompt queued without notification"
      )
      null
    }
    if (nm == null) return false

    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val channel = NotificationChannel(
          WATCH_PROMPT_CHANNEL_ID,
          "Watch Voice Prompts",
          NotificationManager.IMPORTANCE_HIGH
        ).apply {
          description = "Deliver queued voice prompts sent from your Wear OS watch"
        }
        nm.createNotificationChannel(channel)
      }

      val body = if (transcript.isNotBlank()) {
        "Tap to send: “${transcript.take(120)}”"
      } else {
        "Tap to open Alstead and send your watch voice prompt."
      }
      val title = if (projectTitle == "Alstead") {
        "Watch prompt ready"
      } else {
        "Watch prompt · $projectTitle"
      }
      val notification = NotificationCompat.Builder(this, WATCH_PROMPT_CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_alstead_watch_notif)
        .setContentTitle(title)
        .setContentText(body)
        .setStyle(NotificationCompat.BigTextStyle().bigText(body))
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setContentIntent(contentIntent)
        .setAutoCancel(true)
        .build()
      nm.notify(WATCH_PROMPT_NOTIFICATION_ID, notification)
      true
    } catch (err: SecurityException) {
      Log.w("AlsteadWearBridge", "Notification permission revoked while posting watch prompt", err)
      false
    } catch (err: IllegalStateException) {
      Log.w("AlsteadWearBridge", "Could not post watch prompt notification", err)
      false
    } catch (err: IllegalArgumentException) {
      Log.w("AlsteadWearBridge", "Could not build watch prompt notification", err)
      false
    }
  }

  companion object {
    private const val WATCH_PROMPT_CHANNEL_ID = "alstead_watch_prompts"
    private const val WATCH_PROMPT_NOTIFICATION_ID = 4409
  }
}
