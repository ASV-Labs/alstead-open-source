package com.asaltyvet.alstead.wear

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONArray
import org.json.JSONObject

enum class AgentMood {
  IDLE,
  LISTENING,
  THINKING,
  WORKING,
  WAITING,
  DONE,
  FAILED
}

data class WatchProject(
  val key: String,
  val environmentId: String,
  val projectId: String,
  val projectTitle: String,
  val computerLabel: String,
  val activeThreadId: String?,
  val activeThreadTitle: String? = null,
  val statusWord: String,
  val statusTone: String,
  val subtitle: String
)

data class WatchReply(
  val projectTitle: String,
  val threadTitle: String,
  val statusWord: String,
  val replyText: String,
  val receivedAt: Long
)

data class WatchChatMessage(
  val id: String,
  val role: String, // "user" | "agent"
  val text: String,
  val meta: String,
  val timestamp: Long
)

data class WatchUiSnapshot(
  val projects: List<WatchProject> = emptyList(),
  val pinnedProjectKey: String? = null,
  val lastStatusLine: String? = null,
  val lastReply: WatchReply? = null,
  val messages: List<WatchChatMessage> = emptyList(),
  val hasUnreadReply: Boolean = false,
  val autoSpeakReplies: Boolean = false,
  val transientMood: AgentMood? = null
) {
  val activeProject: WatchProject?
    get() = WatchAmbientStore.resolveProject(projects, pinnedProjectKey)

  /** True when any non-pinned project needs approval/input or failed. */
  val hasOtherProjectAttention: Boolean
    get() {
      val currentKey = activeProject?.key
      return projects.any { project ->
        project.key != currentKey &&
          (project.statusTone == "waiting" || project.statusTone == "failed")
      }
    }

  val effectiveMood: AgentMood
    get() {
      transientMood?.let { return it }
      return when (activeProject?.statusTone) {
        "working" -> AgentMood.WORKING
        "waiting" -> AgentMood.WAITING
        "failed" -> AgentMood.FAILED
        "done" -> AgentMood.DONE
        else -> AgentMood.IDLE
      }
    }
}

internal interface WatchPrefsStore {
  fun getString(key: String): String?
  fun getBoolean(key: String, defaultValue: Boolean): Boolean
  fun putString(key: String, value: String)
  fun putBoolean(key: String, value: Boolean)
}

private class AndroidWatchPrefsStore(
  context: Context,
  prefsName: String
) : WatchPrefsStore {
  private val prefs = context.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
  override fun getString(key: String): String? = prefs.getString(key, null)
  override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
    prefs.getBoolean(key, defaultValue)
  override fun putString(key: String, value: String) {
    prefs.edit().putString(key, value).apply()
  }
  override fun putBoolean(key: String, value: Boolean) {
    prefs.edit().putBoolean(key, value).apply()
  }
}

/**
 * Thread-safe local UI projection store for the Wear OS companion app.
 *
 * Security invariant (SEC-022): Only non-sensitive, allowlisted UI projection
 * metadata (project names, thread titles, mood/status, recent watch replies) is
 * persisted to `SharedPreferences`. Authentication tokens, cookies, and
 * credentials must NEVER be stored here; incoming ambient JSON is parsed and
 * re-serialized using an explicit field allowlist before persistence.
 */
object WatchAmbientStore {
  private const val PREFS = "alstead_wear_store_v1"
  internal const val KEY_STATE_JSON = "state_json"
  internal const val KEY_PINNED = "pinned_project_key"
  internal const val KEY_AUTO_SPEAK = "auto_speak"
  internal const val KEY_LAST_REPLY = "last_reply_json"
  internal const val KEY_MESSAGES = "chat_messages_json"
  internal const val KEY_HAS_UNREAD_REPLY = "has_unread_reply"
  private const val MAX_REPLIED_IDS = 24

  private val stateLock = Any()

  private val _state = MutableStateFlow(WatchUiSnapshot())
  val state: StateFlow<WatchUiSnapshot> = _state.asStateFlow()

  @Volatile
  private var hydrated = false

  @Volatile
  private var activeStore: WatchPrefsStore? = null

  private val repliedClientMessageIds = LinkedHashSet<String>()
  private var activePromptClientMessageId: String? = null

  private fun storeFor(context: Context): WatchPrefsStore {
    val appCtx = context.applicationContext ?: context
    return AndroidWatchPrefsStore(appCtx, PREFS)
  }

  fun hydrate(context: Context) {
    hydrateWithStore(storeFor(context))
  }

  internal fun hydrateWithStore(store: WatchPrefsStore) {
    synchronized(stateLock) {
      activeStore = store
      if (hydrated) return

      val projects = parseProjects(store.getString(KEY_STATE_JSON))
      val pinned = store.getString(KEY_PINNED)
      val autoSpeak = store.getBoolean(KEY_AUTO_SPEAK, false)
      val reply = parseReply(store.getString(KEY_LAST_REPLY))
      val messages = parseMessages(store.getString(KEY_MESSAGES))
      val persistedUnread = store.getBoolean(KEY_HAS_UNREAD_REPLY, false)

      _state.update { current ->
        WatchUiSnapshot(
          projects = if (current.projects.isNotEmpty()) current.projects else projects,
          pinnedProjectKey = current.pinnedProjectKey ?: pinned,
          lastStatusLine = current.lastStatusLine,
          lastReply = current.lastReply ?: reply,
          messages = if (current.messages.isNotEmpty()) current.messages else messages,
          hasUnreadReply = current.hasUnreadReply || persistedUnread,
          autoSpeakReplies = autoSpeak,
          transientMood = current.transientMood
        )
      }
      hydrated = true
    }
  }

  private fun ensureHydratedLocked(store: WatchPrefsStore) {
    if (!hydrated) {
      hydrateWithStore(store)
    } else if (activeStore == null) {
      activeStore = store
    }
  }

  fun saveAmbientStateJson(context: Context, stateJson: String) {
    saveAmbientStateJsonWithStore(storeFor(context), stateJson)
  }

  internal fun saveAmbientStateJsonWithStore(store: WatchPrefsStore, stateJson: String) {
    synchronized(stateLock) {
      ensureHydratedLocked(store)
      // Parse first and re-serialize only allowlisted non-secret UI fields (SEC-022).
      val projects = parseProjects(stateJson)
      store.putString(KEY_STATE_JSON, serializeProjects(projects))
      _state.update { current -> reduceAmbientProjectsUpdate(current, projects) }
    }
  }

  internal fun reduceAmbientProjectsUpdate(
    current: WatchUiSnapshot,
    nextProjects: List<WatchProject>
  ): WatchUiSnapshot {
    val prevActive = current.activeProject
    val nextActive = resolveProject(nextProjects, current.pinnedProjectKey)
    val prevTone = prevActive?.statusTone
    val nextTone = nextActive?.statusTone
    val isPendingMood =
      current.transientMood == AgentMood.WORKING || current.transientMood == AgentMood.THINKING

    val leftWorkingState = prevTone == "working" && nextTone != "working"
    val enteredTerminalOrAttentionState =
      nextTone != prevTone && nextTone in setOf("waiting", "failed", "done")
    val shouldClearPendingMood =
      isPendingMood && (leftWorkingState || nextTone == "working" || enteredTerminalOrAttentionState)
    val shouldClearStatusLine =
      (shouldClearPendingMood && nextTone != "working") ||
        (leftWorkingState && current.transientMood == null)

    return current.copy(
      projects = nextProjects,
      transientMood = if (shouldClearPendingMood) null else current.transientMood,
      lastStatusLine = if (shouldClearStatusLine) null else current.lastStatusLine
    )
  }

  fun pinProject(context: Context, projectKey: String) {
    pinProjectWithStore(storeFor(context), projectKey)
  }

  internal fun pinProjectWithStore(store: WatchPrefsStore, projectKey: String) {
    synchronized(stateLock) {
      ensureHydratedLocked(store)
      store.putString(KEY_PINNED, projectKey)
      _state.update { current ->
        val changed = projectKey != current.pinnedProjectKey
        current.copy(
          pinnedProjectKey = projectKey,
          transientMood = if (changed) null else current.transientMood,
          lastStatusLine = if (changed) null else current.lastStatusLine
        )
      }
    }
  }

  fun setAutoSpeak(context: Context, enabled: Boolean) {
    setAutoSpeakWithStore(storeFor(context), enabled)
  }

  internal fun setAutoSpeakWithStore(store: WatchPrefsStore, enabled: Boolean) {
    synchronized(stateLock) {
      ensureHydratedLocked(store)
      store.putBoolean(KEY_AUTO_SPEAK, enabled)
      _state.update { current -> current.copy(autoSpeakReplies = enabled) }
    }
  }

  fun setTransientMood(mood: AgentMood?) {
    synchronized(stateLock) {
      _state.update { current -> current.copy(transientMood = mood) }
    }
  }

  fun markRepliesRead() {
    synchronized(stateLock) {
      activeStore?.putBoolean(KEY_HAS_UNREAD_REPLY, false)
      _state.update { current -> current.copy(hasUnreadReply = false) }
    }
  }

  fun updateStatusLine(status: String?) {
    synchronized(stateLock) {
      _state.update { current -> current.copy(lastStatusLine = status) }
    }
  }

  fun beginPromptDispatch(clientMessageId: String, statusLine: String = "Thinking…") {
    synchronized(stateLock) {
      activePromptClientMessageId = clientMessageId
      _state.update { current ->
        current.copy(
          transientMood = AgentMood.THINKING,
          lastStatusLine = statusLine
        )
      }
    }
  }

  fun updateStatusLineIfCurrentPrompt(
    clientMessageId: String,
    statusLine: String?
  ): Boolean {
    synchronized(stateLock) {
      if (activePromptClientMessageId != clientMessageId) return false
      if (repliedClientMessageIds.contains(clientMessageId)) return false
      _state.update { current -> current.copy(lastStatusLine = statusLine) }
      return true
    }
  }

  /**
   * Atomically transitions transient mood/status only if the current mood matches
   * `expectedMood` (and, when supplied, `clientMessageId` is still the active
   * unreplied prompt). Prevents delayed UI timers from clobbering acks/replies
   * or newer dispatches arriving on binder threads.
   */
  fun transitionIfCurrentMood(
    expectedMood: AgentMood,
    nextMood: AgentMood,
    nextStatusLine: String?,
    clientMessageId: String? = null
  ): Boolean {
    synchronized(stateLock) {
      if (clientMessageId != null) {
        if (activePromptClientMessageId != clientMessageId) return false
        if (repliedClientMessageIds.contains(clientMessageId)) return false
      }
      val current = _state.value
      if (current.transientMood != expectedMood) return false
      _state.value = current.copy(
        transientMood = nextMood,
        lastStatusLine = nextStatusLine
      )
      return true
    }
  }

  fun failPromptIfCurrent(
    clientMessageId: String,
    statusLine: String? = null
  ): Boolean {
    synchronized(stateLock) {
      if (activePromptClientMessageId != clientMessageId) return false
      if (repliedClientMessageIds.contains(clientMessageId)) return false
      activePromptClientMessageId = null
      _state.update { current ->
        current.copy(
          transientMood = AgentMood.FAILED,
          lastStatusLine = statusLine
        )
      }
      return true
    }
  }

  /**
   * Atomically applies a phone prompt acknowledgement unless a full agent reply
   * for `clientMessageId` has already landed on another binder thread.
   */
  fun applyPromptAckIfNotReplied(
    clientMessageId: String?,
    statusLine: String?,
    mood: AgentMood?
  ): Boolean {
    synchronized(stateLock) {
      if (!clientMessageId.isNullOrBlank() && repliedClientMessageIds.contains(clientMessageId)) {
        return false
      }
      if (
        !clientMessageId.isNullOrBlank() &&
        activePromptClientMessageId == clientMessageId &&
        mood != AgentMood.WORKING &&
        mood != AgentMood.THINKING
      ) {
        activePromptClientMessageId = null
      }
      _state.update { current ->
        current.copy(
          lastStatusLine = statusLine,
          transientMood = mood
        )
      }
      return true
    }
  }

  fun recordRepliedClientMessageId(clientMessageId: String?) {
    synchronized(stateLock) {
      recordRepliedClientMessageIdLocked(clientMessageId)
    }
  }

  private fun recordRepliedClientMessageIdLocked(clientMessageId: String?) {
    if (clientMessageId.isNullOrBlank()) return
    if (activePromptClientMessageId == clientMessageId) {
      activePromptClientMessageId = null
    }
    repliedClientMessageIds.remove(clientMessageId)
    repliedClientMessageIds.add(clientMessageId)
    while (repliedClientMessageIds.size > MAX_REPLIED_IDS) {
      val oldest = repliedClientMessageIds.iterator().next()
      repliedClientMessageIds.remove(oldest)
    }
  }

  fun hasReplyForClientMessageId(clientMessageId: String?): Boolean {
    synchronized(stateLock) {
      if (clientMessageId.isNullOrBlank()) return false
      return repliedClientMessageIds.contains(clientMessageId)
    }
  }

  fun appendUserMessage(context: Context, projectTitle: String, text: String) {
    appendUserMessageWithStore(storeFor(context), projectTitle, text)
  }

  internal fun appendUserMessageWithStore(
    store: WatchPrefsStore,
    projectTitle: String,
    text: String
  ) {
    synchronized(stateLock) {
      ensureHydratedLocked(store)
      val now = System.currentTimeMillis()
      val msg = WatchChatMessage(
        id = "u_${now}_${System.nanoTime()}",
        role = "user",
        text = text,
        meta = projectTitle,
        timestamp = now
      )
      var persistedMessages: List<WatchChatMessage> = emptyList()
      _state.update { current ->
        val next = (current.messages + msg).takeLast(20)
        persistedMessages = next
        current.copy(messages = next)
      }
      persistMessages(store, persistedMessages)
    }
  }

  fun saveReply(context: Context, reply: WatchReply) {
    saveReplyWithStore(storeFor(context), reply)
  }

  fun recordAndSaveReply(context: Context, clientMessageId: String?, reply: WatchReply) {
    recordAndSaveReplyWithStore(storeFor(context), clientMessageId, reply)
  }

  internal fun recordAndSaveReplyWithStore(
    store: WatchPrefsStore,
    clientMessageId: String?,
    reply: WatchReply
  ) {
    synchronized(stateLock) {
      recordRepliedClientMessageIdLocked(clientMessageId)
      saveReplyWithStore(store, reply)
    }
  }

  internal fun saveReplyWithStore(store: WatchPrefsStore, reply: WatchReply) {
    synchronized(stateLock) {
      ensureHydratedLocked(store)
      val obj = JSONObject()
        .put("projectTitle", reply.projectTitle)
        .put("threadTitle", reply.threadTitle)
        .put("statusWord", reply.statusWord)
        .put("replyText", reply.replyText)
        .put("receivedAt", reply.receivedAt)
      store.putString(KEY_LAST_REPLY, obj.toString())
      store.putBoolean(KEY_HAS_UNREAD_REPLY, true)

      val msg = WatchChatMessage(
        id = "a_${reply.receivedAt}_${System.nanoTime()}",
        role = "agent",
        text = reply.replyText,
        meta = "${reply.projectTitle} · ${reply.statusWord}",
        timestamp = reply.receivedAt
      )
      val mood = when (reply.statusWord.lowercase()) {
        "needs you" -> AgentMood.WAITING
        "failed" -> AgentMood.FAILED
        else -> AgentMood.DONE
      }
      var persistedMessages: List<WatchChatMessage> = emptyList()
      _state.update { current ->
        val nextMessages = (current.messages + msg).takeLast(20)
        persistedMessages = nextMessages
        current.copy(
          lastReply = reply,
          messages = nextMessages,
          hasUnreadReply = true,
          transientMood = mood,
          lastStatusLine = "${reply.projectTitle} · ${reply.statusWord}"
        )
      }
      persistMessages(store, persistedMessages)
    }
  }

  internal fun resetForTest() {
    synchronized(stateLock) {
      hydrated = false
      activeStore = null
      activePromptClientMessageId = null
      repliedClientMessageIds.clear()
      _state.value = WatchUiSnapshot()
    }
  }

  private fun serializeProjects(projects: List<WatchProject>): String {
    val arr = JSONArray()
    for (project in projects) {
      arr.put(
        JSONObject()
          .put("key", project.key)
          .put("environmentId", project.environmentId)
          .put("projectId", project.projectId)
          .put("projectTitle", project.projectTitle)
          .put("computerLabel", project.computerLabel)
          .put("activeThreadId", project.activeThreadId ?: JSONObject.NULL)
          .put("activeThreadTitle", project.activeThreadTitle ?: JSONObject.NULL)
          .put("statusWord", project.statusWord)
          .put("statusTone", project.statusTone)
          .put("subtitle", project.subtitle)
      )
    }
    return JSONObject().put("projects", arr).toString()
  }

  private fun persistMessages(store: WatchPrefsStore, messages: List<WatchChatMessage>) {
    val arr = JSONArray()
    for (msg in messages) {
      arr.put(
        JSONObject()
          .put("id", msg.id)
          .put("role", msg.role)
          .put("text", msg.text)
          .put("meta", msg.meta)
          .put("timestamp", msg.timestamp)
      )
    }
    store.putString(KEY_MESSAGES, arr.toString())
  }

  private fun parseMessages(json: String?): List<WatchChatMessage> {
    if (json.isNullOrBlank()) return emptyList()
    val arr = runCatching { JSONArray(json) }.getOrNull() ?: return emptyList()
    val out = mutableListOf<WatchChatMessage>()
    for (i in 0 until arr.length()) {
      val obj = arr.optJSONObject(i) ?: continue
      val text = obj.optNullableString("text") ?: continue
      out.add(
        WatchChatMessage(
          id = obj.optNonBlankString("id", "m_$i"),
          role = obj.optNonBlankString("role", "agent"),
          text = text,
          meta = obj.optNonBlankString("meta", "Alstead"),
          timestamp = obj.optLong("timestamp", 0L)
        )
      )
    }
    return out
  }

  fun parseProjects(stateJson: String?): List<WatchProject> {
    if (stateJson.isNullOrBlank()) return emptyList()
    val root = runCatching { JSONObject(stateJson) }.getOrNull() ?: return emptyList()
    val arr = root.optJSONArray("projects") ?: return emptyList()
    val out = mutableListOf<WatchProject>()
    for (i in 0 until arr.length()) {
      val item = arr.optJSONObject(i) ?: continue
      val key = item.optNullableString("key") ?: continue
      val envId = item.optNullableString("environmentId") ?: continue
      val projId = item.optNullableString("projectId") ?: continue
      val title = item.optNullableString("projectTitle") ?: continue
      out.add(
        WatchProject(
          key = key,
          environmentId = envId,
          projectId = projId,
          projectTitle = title,
          computerLabel = item.optNonBlankString("computerLabel", "Computer"),
          activeThreadId = item.optNullableString("activeThreadId"),
          activeThreadTitle = item.optNullableString("activeThreadTitle"),
          statusWord = item.optNonBlankString("statusWord", "Idle"),
          statusTone = item.optNonBlankString("statusTone", "idle"),
          subtitle = item.optNullableString("subtitle") ?: ""
        )
      )
    }
    return out
  }

  fun parseReply(json: String?): WatchReply? {
    if (json.isNullOrBlank()) return null
    val obj = runCatching { JSONObject(json) }.getOrNull() ?: return null
    val text = obj.optNullableString("replyText") ?: return null
    return WatchReply(
      projectTitle = obj.optNonBlankString("projectTitle", "Alstead"),
      threadTitle = obj.optNullableString("threadTitle") ?: "",
      statusWord = obj.optNonBlankString("statusWord", "Done"),
      replyText = text,
      receivedAt = obj.optLong("receivedAt", System.currentTimeMillis())
    )
  }

  internal fun JSONObject.optNullableString(name: String): String? {
    if (isNull(name)) return null
    return optString(name).takeIf { it.isNotBlank() }
  }

  internal fun JSONObject.optNonBlankString(name: String, fallback: String): String {
    return optNullableString(name) ?: fallback
  }

  fun resolveProject(projects: List<WatchProject>, pinnedKey: String?): WatchProject? {
    if (projects.isEmpty()) return null
    if (!pinnedKey.isNullOrBlank()) {
      return projects.firstOrNull { it.key == pinnedKey }
    }
    return projects.first()
  }

  fun buildVoicePromptPayload(
    clientMessageId: String,
    project: WatchProject?,
    transcript: String
  ): String {
    return JSONObject()
      .put("clientMessageId", clientMessageId)
      .put("environmentId", project?.environmentId ?: "")
      .put("projectId", project?.projectId ?: "")
      .put("threadId", project?.activeThreadId ?: "")
      .put("transcript", transcript.trim())
      .toString()
  }
}
