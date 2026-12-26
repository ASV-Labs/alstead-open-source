package expo.modules.t3voiceambient

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.speech.RecognizerIntent
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale

class T3VoiceAmbientModule : Module() {
  private var speechPromise: Promise? = null

  override fun definition() = ModuleDefinition {
    Name("T3VoiceAmbient")
    Events("onWatchVoicePrompt", "onWatchSyncRequested")

    OnCreate {
      registerWatchCallbacks()
    }

    OnDestroy {
      WearDataLayerBridge.livePromptListener = null
      WearDataLayerBridge.liveSyncRequestListener = null
      speechPromise = null
    }

    AsyncFunction("startQuickDictation") { prompt: String?, promise: Promise ->
      startSpeechCapture(prompt, promise)
    }

    OnActivityResult { _, payload ->
      handleSpeechActivityResult(payload.requestCode, payload.resultCode, payload.data)
    }

    Function("syncAmbientState") { stateJson: String, scheme: String ->
      val context = appContext.reactContext ?: return@Function
      AmbientWidgetStore.saveAmbientState(context, stateJson, scheme)
      ProjectTalkWidgetProvider.refreshAll(context)
      WearDataLayerBridge.pushAmbientState(context, stateJson)
    }

    Function("sendWatchAck") { ackJson: String ->
      val context = appContext.reactContext ?: return@Function
      WearDataLayerBridge.sendMessageToAllNodes(
        context,
        WearDataLayerBridge.PATH_PROMPT_ACK,
        ackJson
      )
    }

    Function("sendWatchReply") { replyJson: String ->
      val context = appContext.reactContext ?: return@Function
      WearDataLayerBridge.sendMessageToAllNodes(
        context,
        WearDataLayerBridge.PATH_AGENT_REPLY,
        replyJson
      )
    }

    Function("drainPendingWatchPrompts") {
      val context = appContext.reactContext ?: return@Function emptyList<String>()
      AmbientWidgetStore.drainPendingWatchPrompts(context)
    }
  }

  private fun registerWatchCallbacks() {
    WearDataLayerBridge.livePromptListener = { payloadJson ->
      if (appContext.reactContext == null) {
        false
      } else {
        runCatching {
          sendEvent("onWatchVoicePrompt", mapOf("payloadJson" to payloadJson))
          true
        }.getOrDefault(false)
      }
    }
    WearDataLayerBridge.liveSyncRequestListener = {
      if (appContext.reactContext != null) {
        runCatching {
          sendEvent("onWatchSyncRequested", emptyMap<String, Any>())
        }
      }
    }
  }

  private fun startSpeechCapture(prompt: String?, promise: Promise) {
    val activity = appContext.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "Alstead is not in the foreground.", null)
      return
    }
    // If a previous speech prompt was interrupted externally (e.g., task switch),
    // cancel its stale promise instead of permanently wedging voice capture.
    speechPromise?.let { stale ->
      speechPromise = null
      runCatching { stale.resolve(mapOf("transcript" to "", "cancelled" to true)) }
    }

    val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(
        RecognizerIntent.EXTRA_LANGUAGE_MODEL,
        RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
      )
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault())
      putExtra(
        RecognizerIntent.EXTRA_PROMPT,
        prompt?.takeIf { it.isNotBlank() } ?: "Speak to Alstead"
      )
      putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
    }

    if (intent.resolveActivity(activity.packageManager) == null) {
      promise.reject(
        "SPEECH_UNAVAILABLE",
        "No Android speech recognition service is available on this device. " +
          "You can still type or use keyboard dictation below.",
        null
      )
      return
    }

    speechPromise = promise
    try {
      activity.startActivityForResult(intent, SPEECH_REQUEST_CODE)
    } catch (err: ActivityNotFoundException) {
      rejectSpeechStart(err)
    } catch (err: SecurityException) {
      rejectSpeechStart(err)
    }
  }

  private fun rejectSpeechStart(err: Throwable) {
    val pending = speechPromise ?: return
    speechPromise = null
    pending.reject(
      "SPEECH_UNAVAILABLE",
      "Could not start Android speech recognition. " +
        "You can still type or use keyboard dictation below.",
      err
    )
  }

  private fun handleSpeechActivityResult(
    requestCode: Int,
    resultCode: Int,
    data: Intent?
  ) {
    if (requestCode != SPEECH_REQUEST_CODE) return
    val pending = speechPromise ?: return
    speechPromise = null
    if (resultCode == Activity.RESULT_OK) {
      val matches = data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
      val transcript = matches?.firstOrNull()?.trim().orEmpty()
      pending.resolve(mapOf("transcript" to transcript, "cancelled" to false))
    } else {
      pending.resolve(mapOf("transcript" to "", "cancelled" to true))
    }
  }

  companion object {
    private const val SPEECH_REQUEST_CODE = 7842
  }
}
