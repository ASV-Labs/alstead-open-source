package expo.modules.t3voiceambient

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class AmbientProjectItem(
  val key: String,
  val environmentId: String,
  val projectId: String,
  val projectTitle: String,
  val computerLabel: String,
  val activeThreadId: String?,
  val activeThreadTitle: String?,
  val statusWord: String,
  val statusTone: String,
  val subtitle: String
)

internal object AmbientWidgetStore {
  private const val PREFS_NAME = "alstead_voice_ambient_v1"
  private const val KEY_STATE_JSON = "ambient_state_json"
  private const val KEY_SCHEME = "deep_link_scheme"
  private const val KEY_PENDING_WATCH_PROMPTS = "pending_watch_prompts"
  private const val PREFIX_WIDGET_PIN = "widget_pin_"
  private const val DEFAULT_SUBTITLE = "Tap Speak to talk to this project"
  private const val MAX_PENDING_WATCH_PROMPTS = 10

  private val promptQueueLock = Any()

  fun saveAmbientState(context: Context, stateJson: String, scheme: String) {
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString(KEY_STATE_JSON, stateJson)
      .putString(KEY_SCHEME, scheme.ifBlank { "alstead-preview" })
      .apply()
  }

  fun readAmbientStateJson(context: Context): String? {
    return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_STATE_JSON, null)
  }

  fun readScheme(context: Context): String {
    return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_SCHEME, null)
      ?.takeIf { it.isNotBlank() }
      ?: "alstead-preview"
  }

  fun setWidgetPinnedProjectKey(context: Context, appWidgetId: Int, projectKey: String) {
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString("$PREFIX_WIDGET_PIN$appWidgetId", projectKey)
      .apply()
  }

  fun getWidgetPinnedProjectKey(context: Context, appWidgetId: Int): String? {
    return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString("$PREFIX_WIDGET_PIN$appWidgetId", null)
  }

  fun clearWidgetPin(context: Context, appWidgetId: Int) {
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .remove("$PREFIX_WIDGET_PIN$appWidgetId")
      .apply()
  }

  fun enqueuePendingWatchPrompt(context: Context, payloadJson: String) {
    if (payloadJson.isBlank()) return
    synchronized(promptQueueLock) {
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val next = appendPendingPromptJson(
        existingJson = prefs.getString(KEY_PENDING_WATCH_PROMPTS, "[]"),
        payloadJson = payloadJson,
        maxItems = MAX_PENDING_WATCH_PROMPTS
      )
      prefs.edit().putString(KEY_PENDING_WATCH_PROMPTS, next).apply()
    }
  }

  fun drainPendingWatchPrompts(context: Context): List<String> {
    synchronized(promptQueueLock) {
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val raw = prefs.getString(KEY_PENDING_WATCH_PROMPTS, null) ?: return emptyList()
      prefs.edit().remove(KEY_PENDING_WATCH_PROMPTS).apply()
      return parsePendingPromptQueue(raw)
    }
  }

  internal fun appendPendingPromptJson(
    existingJson: String?,
    payloadJson: String,
    maxItems: Int = MAX_PENDING_WATCH_PROMPTS
  ): String {
    if (payloadJson.isBlank()) return existingJson ?: "[]"
    val existing = parsePendingPromptQueue(existingJson).toMutableList()
    val incomingId = extractClientMessageId(payloadJson)
    if (incomingId != null) {
      existing.removeAll { extractClientMessageId(it) == incomingId }
    }
    existing.add(payloadJson)
    val trimmed = existing.takeLast(maxItems)
    val arr = JSONArray()
    for (item in trimmed) {
      arr.put(item)
    }
    return arr.toString()
  }

  internal fun parsePendingPromptQueue(raw: String?): List<String> {
    if (raw.isNullOrBlank()) return emptyList()
    val arr = runCatching { JSONArray(raw) }.getOrElse { return emptyList() }
    val out = mutableListOf<String>()
    for (i in 0 until arr.length()) {
      if (!arr.isNull(i)) {
        arr.optString(i).takeIf { it.isNotBlank() }?.let(out::add)
      }
    }
    return out
  }

  private fun extractClientMessageId(payloadJson: String): String? {
    val obj = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return null
    return obj.optNullableString("clientMessageId")
  }

  fun parseProjects(stateJson: String?): List<AmbientProjectItem> {
    if (stateJson.isNullOrBlank()) return emptyList()
    val root = runCatching { JSONObject(stateJson) }.getOrNull() ?: return emptyList()
    val projects = root.optJSONArray("projects") ?: return emptyList()
    val result = mutableListOf<AmbientProjectItem>()
    for (i in 0 until projects.length()) {
      val item = projects.optJSONObject(i) ?: continue
      val key = item.optNullableString("key") ?: continue
      val environmentId = item.optNullableString("environmentId") ?: continue
      val projectId = item.optNullableString("projectId") ?: continue
      val projectTitle = item.optNullableString("projectTitle") ?: continue
      result.add(
        AmbientProjectItem(
          key = key,
          environmentId = environmentId,
          projectId = projectId,
          projectTitle = projectTitle,
          computerLabel = item.optNonBlankString("computerLabel", "Computer"),
          activeThreadId = item.optNullableString("activeThreadId"),
          activeThreadTitle = item.optNullableString("activeThreadTitle"),
          statusWord = item.optNonBlankString("statusWord", "Idle"),
          statusTone = item.optNonBlankString("statusTone", "idle"),
          subtitle = item.optNonBlankString("subtitle", DEFAULT_SUBTITLE)
        )
      )
    }
    return result
  }

  fun resolveProjectForWidget(
    projects: List<AmbientProjectItem>,
    pinnedKey: String?
  ): AmbientProjectItem? {
    if (projects.isEmpty()) return null
    if (!pinnedKey.isNullOrBlank()) {
      projects.firstOrNull { it.key == pinnedKey }?.let { return it }
    }
    return projects.first()
  }

  internal fun JSONObject.optNullableString(name: String): String? {
    if (isNull(name)) return null
    return optString(name).takeIf { it.isNotBlank() }
  }

  internal fun JSONObject.optNonBlankString(name: String, fallback: String): String {
    return optNullableString(name) ?: fallback
  }
}
