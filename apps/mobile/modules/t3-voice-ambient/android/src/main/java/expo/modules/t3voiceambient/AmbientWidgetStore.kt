package expo.modules.t3voiceambient

import android.content.Context
import android.graphics.Color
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

  fun defaultSchemeForPackage(packageName: String): String = when {
    packageName.endsWith(".dev") -> "alstead-dev"
    packageName.endsWith(".preview") -> "alstead-preview"
    else -> "alstead"
  }

  fun statusColorForTone(tone: String): Int = when (tone) {
    "working" -> Color.parseColor("#3B82F6") // Workshop blue
    "waiting" -> Color.parseColor("#F59E0B") // Workshop amber
    "failed" -> Color.parseColor("#EF4444") // Workshop red
    "done" -> Color.parseColor("#10B981") // Workshop emerald green
    else -> Color.parseColor("#8E8E93") // Neutral gray for idle
  }

  fun saveAmbientState(context: Context, stateJson: String, scheme: String) {
    val defaultScheme = defaultSchemeForPackage(context.packageName)
    val sanitizedScheme = scheme.trim().takeIf {
      it.isNotEmpty() && isSchemeValidForPackage(it, context.packageName)
    } ?: defaultScheme
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString(KEY_STATE_JSON, stateJson)
      .putString(KEY_SCHEME, sanitizedScheme)
      .apply()
  }

  fun readAmbientStateJson(context: Context): String? =
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_STATE_JSON, null)

  fun readScheme(context: Context): String {
    val saved = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_SCHEME, null)
      ?.trim()
    if (!saved.isNullOrEmpty() && isSchemeValidForPackage(saved, context.packageName)) {
      return saved
    }
    return defaultSchemeForPackage(context.packageName)
  }

  internal fun isSchemeValidForPackage(scheme: String, packageName: String): Boolean = when {
    packageName.endsWith(".dev") -> scheme == "alstead-dev" || scheme == "haven-dev"
    packageName.endsWith(".preview") -> scheme == "alstead-preview" || scheme == "haven-preview"
    else -> scheme == "alstead" || scheme == "haven"
  }

  fun setWidgetPinnedProjectKey(context: Context, appWidgetId: Int, projectKey: String) {
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString("$PREFIX_WIDGET_PIN$appWidgetId", projectKey)
      .apply()
  }

  fun getWidgetPinnedProjectKey(context: Context, appWidgetId: Int): String? =
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString("$PREFIX_WIDGET_PIN$appWidgetId", null)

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
    val arr = if (raw.isNullOrBlank()) null else runCatching { JSONArray(raw) }.getOrNull()
    if (arr == null) return emptyList()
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
    val root = if (stateJson.isNullOrBlank()) {
      null
    } else {
      runCatching { JSONObject(stateJson) }.getOrNull()
    }
    val projects = root?.optJSONArray("projects") ?: return emptyList()
    val result = mutableListOf<AmbientProjectItem>()
    for (i in 0 until projects.length()) {
      projects.optJSONObject(i)?.let(::parseProjectItem)?.let(result::add)
    }
    return result
  }

  private fun parseProjectItem(item: JSONObject): AmbientProjectItem? {
    val key = item.optNullableString("key")
    val environmentId = item.optNullableString("environmentId")
    val projectId = item.optNullableString("projectId")
    val projectTitle = item.optNullableString("projectTitle")
    val hasRequiredFields =
      key != null && environmentId != null && projectId != null && projectTitle != null
    return if (!hasRequiredFields) {
      null
    } else {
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
    }
  }

  fun resolveProjectForWidget(
    projects: List<AmbientProjectItem>,
    pinnedKey: String?
  ): AmbientProjectItem? = when {
    projects.isEmpty() -> null
    !pinnedKey.isNullOrBlank() -> projects.firstOrNull { it.key == pinnedKey } ?: projects.first()
    else -> projects.first()
  }

  internal fun JSONObject.optNullableString(name: String): String? {
    if (isNull(name)) return null
    return optString(name).takeIf { it.isNotBlank() }
  }

  internal fun JSONObject.optNonBlankString(name: String, fallback: String): String =
    optNullableString(name) ?: fallback
}
