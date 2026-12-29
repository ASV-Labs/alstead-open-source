package com.asaltyvet.alstead.wear

import android.content.Intent
import android.os.Bundle
import android.speech.RecognizerIntent
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.lifecycleScope
import androidx.wear.compose.foundation.ExperimentalWearFoundationApi
import androidx.wear.compose.foundation.HierarchicalFocusCoordinator
import androidx.wear.compose.foundation.SwipeToDismissBoxState
import androidx.wear.compose.foundation.edgeSwipeToDismiss
import androidx.wear.compose.foundation.lazy.AutoCenteringParams
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.ScalingLazyColumnDefaults
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.foundation.rememberSwipeToDismissBoxState
import androidx.wear.compose.foundation.rotary.RotaryScrollableDefaults
import androidx.wear.compose.material.Chip
import androidx.wear.compose.material.ChipDefaults
import androidx.wear.compose.material.CompactChip
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PositionIndicator
import androidx.wear.compose.material.Scaffold
import androidx.wear.compose.material.SwipeToDismissBox
import androidx.wear.compose.material.Text
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Locale
import java.util.UUID

private enum class WatchScreenMode {
  COMPANION,
  CHAT,
  PROJECTS
}

private val PREVIEW_MOOD_CYCLE = listOf(
  null,
  AgentMood.THINKING,
  AgentMood.WORKING,
  AgentMood.WAITING,
  AgentMood.DONE,
  AgentMood.LISTENING
)

private val QUICK_PROMPTS = listOf(
  "Morning brief" to "Give me a concise Morning Desk Brief for this repository across recent commits, dirty files, and open work.",
  "Local check" to "Report active local compute telemetry, loaded models, and current JEV routing status.",
  "Status?" to "Give me a quick one-sentence status update on what you're doing.",
  "Summarize" to "Summarize your latest progress in two short sentences.",
  "Run tests" to "Run the relevant test suite and let me know if everything passes.",
  "Approve" to "Looks good — please proceed."
)

class MainActivity : ComponentActivity(), TextToSpeech.OnInitListener {
  private var tts: TextToSpeech? = null
  private val ttsReady = mutableStateOf(false)
  private val isSpeaking = mutableStateOf(false)
  private var activeUtteranceId: String? = null
  private var lastSpokenReplyTimestamp = 0L

  private val pendingTranscript = mutableStateOf<String?>(null)
  private val activeScreen = mutableStateOf(WatchScreenMode.COMPANION)
  private val transientError = mutableStateOf<String?>(null)
  private val previewMoodIndex = mutableIntStateOf(0)

  private val speechLauncher = registerForActivityResult(
    ActivityResultContracts.StartActivityForResult()
  ) { result ->
    if (result.resultCode == RESULT_OK) {
      val spoken = result.data
        ?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
        ?.firstOrNull()
        ?.trim()
      if (!spoken.isNullOrEmpty()) {
        transientError.value = null
        previewMoodIndex.intValue = 0
        pendingTranscript.value = spoken
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    WatchAmbientStore.hydrate(this)
    // Avoid reading stale replies persisted from previous sessions on cold launch.
    lastSpokenReplyTimestamp = WatchAmbientStore.state.value.lastReply?.receivedAt ?: 0L
    tts = TextToSpeech(this, this)

    lifecycleScope.launch {
      WatchPhoneMessenger.requestSyncFromPhone(this@MainActivity)
      WatchPhoneMessenger.pullLatestAmbientState(this@MainActivity)
      WatchPhoneMessenger.refreshWatchSurfaces(this@MainActivity)
    }

    handleLaunchIntent(intent)

    setContent {
      MaterialTheme {
        val ui by WatchAmbientStore.state.collectAsState()
        val spoken by pendingTranscript
        val screen by activeScreen
        val errorText by transientError
        val previewIdx by previewMoodIndex
        val speaking by isSpeaking
        val speechEngineReady by ttsReady
        val scope = rememberCoroutineScope()

        // Optional auto-speak when a new agent reply lands while open.
        LaunchedEffect(ui.lastReply?.receivedAt, ui.autoSpeakReplies, speechEngineReady) {
          val reply = ui.lastReply ?: return@LaunchedEffect
          if (speechEngineReady && ui.autoSpeakReplies && reply.receivedAt > lastSpokenReplyTimestamp) {
            lastSpokenReplyTimestamp = reply.receivedAt
            speakOutLoud(reply.replyText)
          }
        }

        // Gently settle transient DONE / FAILED moods back to live project state.
        LaunchedEffect(ui.transientMood) {
          if (ui.transientMood == AgentMood.DONE || ui.transientMood == AgentMood.FAILED) {
            delay(6_500L)
            WatchAmbientStore.setTransientMood(null)
          }
        }

        // Auto-exit mood preview back to live project state after 18s.
        LaunchedEffect(previewIdx) {
          if (previewIdx != 0) {
            delay(18_000L)
            previewMoodIndex.intValue = 0
          }
        }

        // Auto-clear transient error toast after a few seconds.
        LaunchedEffect(errorText) {
          if (!errorText.isNullOrBlank()) {
            delay(4_500L)
            transientError.value = null
          }
        }

        val previewMood = PREVIEW_MOOD_CYCLE.getOrNull(previewIdx)
        val displayMood = when {
          spoken != null -> AgentMood.LISTENING
          previewMood != null -> previewMood
          else -> ui.effectiveMood
        }

        // Keep screen awake ONLY while actively listening or counting down to send.
        val keepAwake = spoken != null || displayMood == AgentMood.LISTENING
        LaunchedEffect(keepAwake) {
          if (keepAwake) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          }
        }

        val dispatchPrompt: (String) -> Unit = { promptText ->
          pendingTranscript.value = null
          previewMoodIndex.intValue = 0
          val targetProject = ui.activeProject
          if (targetProject == null) {
            transientError.value = if (!ui.pinnedProjectKey.isNullOrBlank()) {
              "Pinned project offline — switch project first"
            } else {
              "No project available — sync from phone"
            }
            WatchAmbientStore.setTransientMood(AgentMood.FAILED)
          } else {
            val projectTitle = targetProject.projectTitle
            val clientMessageId = "w_${UUID.randomUUID()}"
            WatchAmbientStore.appendUserMessage(this@MainActivity, projectTitle, promptText)
            WatchAmbientStore.beginPromptDispatch(clientMessageId, "Thinking…")
            scope.launch {
              val payload = WatchAmbientStore.buildVoicePromptPayload(
                clientMessageId = clientMessageId,
                project = targetProject,
                transcript = promptText
              )
              val sent = WatchPhoneMessenger.sendVoicePrompt(this@MainActivity, payload)
              sent.onSuccess {
                WatchPhoneMessenger.buzz(this@MainActivity, doubleTap = false)
                WatchAmbientStore.updateStatusLineIfCurrentPrompt(
                  clientMessageId,
                  "Sent to $projectTitle"
                )
                delay(1_400L)
                WatchAmbientStore.transitionIfCurrentMood(
                  expectedMood = AgentMood.THINKING,
                  nextMood = AgentMood.WORKING,
                  nextStatusLine = "Working on $projectTitle",
                  clientMessageId = clientMessageId
                )
              }.onFailure { err ->
                transientError.value = err.message ?: "Phone unreachable"
                WatchAmbientStore.failPromptIfCurrent(clientMessageId, null)
              }
            }
          }
        }

        WatchRootScreen(
          ui = ui,
          screen = screen,
          displayMood = displayMood,
          isPreviewingMood = previewMood != null,
          isSpeaking = speaking,
          spokenDraft = spoken,
          errorText = errorText,
          onDismissError = { transientError.value = null },
          onTapAgent = {
            WatchPhoneMessenger.buzz(this@MainActivity, doubleTap = false)
          },
          onCyclePreviewMood = {
            previewMoodIndex.intValue = (previewMoodIndex.intValue + 1) % PREVIEW_MOOD_CYCLE.size
            WatchPhoneMessenger.buzz(this@MainActivity, doubleTap = false)
          },
          onOpenProjects = { activeScreen.value = WatchScreenMode.PROJECTS },
          onOpenChat = {
            WatchAmbientStore.markRepliesRead()
            WatchPhoneMessenger.refreshWatchSurfaces(this@MainActivity)
            activeScreen.value = WatchScreenMode.CHAT
          },
          onReturnToCompanion = { activeScreen.value = WatchScreenMode.COMPANION },
          onStartListening = {
            previewMoodIndex.intValue = 0
            startWristSpeech(ui.activeProject?.projectTitle)
          },
          onCancelDraft = { pendingTranscript.value = null },
          onSendDraft = dispatchPrompt,
          onSendQuickPrompt = { promptText ->
            activeScreen.value = WatchScreenMode.COMPANION
            dispatchPrompt(promptText)
          },
          onPinProject = { key ->
            WatchAmbientStore.pinProject(this@MainActivity, key)
            WatchPhoneMessenger.refreshWatchSurfaces(this@MainActivity)
            previewMoodIndex.intValue = 0
            activeScreen.value = WatchScreenMode.COMPANION
          },
          onSyncNow = {
            scope.launch {
              WatchPhoneMessenger.buzz(this@MainActivity, doubleTap = false)
              val res = WatchPhoneMessenger.requestSyncFromPhone(this@MainActivity)
              delay(400L)
              WatchPhoneMessenger.pullLatestAmbientState(this@MainActivity)
              WatchPhoneMessenger.refreshWatchSurfaces(this@MainActivity)
              if (res.isFailure) {
                transientError.value = "Open Alstead on your phone to sync"
              }
            }
          },
          onReadReplyAloud = { text -> speakOutLoud(text) },
          onToggleSpeakLatest = { text -> toggleSpeakOutLoud(text) },
          onToggleAutoSpeak = { enabled ->
            WatchAmbientStore.setAutoSpeak(this@MainActivity, enabled)
          }
        )
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleLaunchIntent(intent)
  }

  private fun handleLaunchIntent(intent: Intent?) {
    if (intent == null) return
    if (intent.getBooleanExtra(EXTRA_OPEN_PICKER, false)) {
      activeScreen.value = WatchScreenMode.PROJECTS
      return
    }
    if (intent.getBooleanExtra(EXTRA_AUTO_LISTEN, false)) {
      activeScreen.value = WatchScreenMode.COMPANION
      val projectName = WatchAmbientStore.state.value.activeProject?.projectTitle
      startWristSpeech(projectName)
    }
  }

  private fun startWristSpeech(projectName: String?) {
    stopSpeaking()
    transientError.value = null
    val speechIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(
        RecognizerIntent.EXTRA_LANGUAGE_MODEL,
        RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
      )
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault())
      putExtra(
        RecognizerIntent.EXTRA_PROMPT,
        if (projectName.isNullOrBlank()) "Talk to Agent" else "Speak to $projectName"
      )
    }
    runCatching { speechLauncher.launch(speechIntent) }
      .onFailure { transientError.value = "Speech recognizer unavailable on watch." }
  }

  private fun speakOutLoud(text: String) {
    if (!ttsReady.value || text.isBlank()) return
    val utteranceId = "alstead_reply_${System.nanoTime()}"
    activeUtteranceId = utteranceId
    isSpeaking.value = true
    val result = tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId)
    if (result != TextToSpeech.SUCCESS) {
      activeUtteranceId = null
      isSpeaking.value = false
    }
  }

  private fun toggleSpeakOutLoud(text: String?) {
    if (isSpeaking.value) {
      stopSpeaking()
    } else if (!text.isNullOrBlank()) {
      speakOutLoud(text)
    }
  }

  private fun stopSpeaking() {
    activeUtteranceId = null
    isSpeaking.value = false
    tts?.stop()
  }

  override fun onInit(status: Int) {
    val ready = status == TextToSpeech.SUCCESS
    ttsReady.value = ready
    if (ready) {
      tts?.language = Locale.getDefault()
      tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) {
          runOnUiThread {
            if (utteranceId == activeUtteranceId) {
              isSpeaking.value = true
            }
          }
        }

        override fun onDone(utteranceId: String?) {
          runOnUiThread {
            if (utteranceId == activeUtteranceId) {
              activeUtteranceId = null
              isSpeaking.value = false
            }
          }
        }

        @Deprecated("Deprecated in Java")
        override fun onError(utteranceId: String?) {
          runOnUiThread {
            if (utteranceId == activeUtteranceId) {
              activeUtteranceId = null
              isSpeaking.value = false
            }
          }
        }

        override fun onError(utteranceId: String?, errorCode: Int) {
          runOnUiThread {
            if (utteranceId == activeUtteranceId) {
              activeUtteranceId = null
              isSpeaking.value = false
            }
          }
        }

        override fun onStop(utteranceId: String?, interrupted: Boolean) {
          runOnUiThread {
            if (utteranceId == activeUtteranceId) {
              activeUtteranceId = null
              isSpeaking.value = false
            }
          }
        }
      })
    }
  }

  override fun onDestroy() {
    activeUtteranceId = null
    isSpeaking.value = false
    tts?.stop()
    tts?.shutdown()
    super.onDestroy()
  }

  companion object {
    const val EXTRA_AUTO_LISTEN = "alstead_auto_listen"
    const val EXTRA_OPEN_PICKER = "alstead_open_picker"
  }
}

@OptIn(ExperimentalWearFoundationApi::class)
@Composable
private fun WatchRootScreen(
  ui: WatchUiSnapshot,
  screen: WatchScreenMode,
  displayMood: AgentMood,
  isPreviewingMood: Boolean,
  isSpeaking: Boolean,
  spokenDraft: String?,
  errorText: String?,
  onDismissError: () -> Unit,
  onTapAgent: () -> Unit,
  onCyclePreviewMood: () -> Unit,
  onOpenProjects: () -> Unit,
  onOpenChat: () -> Unit,
  onReturnToCompanion: () -> Unit,
  onStartListening: () -> Unit,
  onCancelDraft: () -> Unit,
  onSendDraft: (String) -> Unit,
  onSendQuickPrompt: (String) -> Unit,
  onPinProject: (String) -> Unit,
  onSyncNow: () -> Unit,
  onReadReplyAloud: (String) -> Unit,
  onToggleSpeakLatest: (String?) -> Unit,
  onToggleAutoSpeak: (Boolean) -> Unit
) {
  BackHandler(enabled = spokenDraft != null) {
    onCancelDraft()
  }
  BackHandler(enabled = spokenDraft == null && screen != WatchScreenMode.COMPANION) {
    onReturnToCompanion()
  }

  val effectiveScreen = if (spokenDraft != null) WatchScreenMode.COMPANION else screen

  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(Color.Black)
  ) {
    AnimatedContent(
      targetState = effectiveScreen,
      transitionSpec = {
        fadeIn(animationSpec = tween(220)) togetherWith fadeOut(animationSpec = tween(180))
      },
      label = "watch_screen"
    ) { current ->
      HierarchicalFocusCoordinator(requiresFocus = { current == effectiveScreen }) {
        when (current) {
          WatchScreenMode.COMPANION -> CompanionStageScreen(
            ui = ui,
            mood = displayMood,
            isPreviewingMood = isPreviewingMood,
            spokenDraft = spokenDraft,
            errorText = errorText,
            onDismissError = onDismissError,
            onTapAgent = onTapAgent,
            onCyclePreviewMood = onCyclePreviewMood,
            onOpenProjects = onOpenProjects,
            onOpenChat = onOpenChat,
            onSpeak = onStartListening,
            onCancelDraft = onCancelDraft,
            onSendDraft = onSendDraft
          )
          WatchScreenMode.CHAT -> {
            val swipeState = rememberSwipeToDismissBoxState()
            SwipeToDismissBox(
              onDismissed = onReturnToCompanion,
              state = swipeState,
              backgroundScrimColor = Color.Black,
              contentScrimColor = Color.Black,
              backgroundKey = WatchScreenMode.COMPANION,
              contentKey = WatchScreenMode.CHAT,
              hasBackground = true
            ) { isBackground ->
              if (isBackground) {
                CompanionStageScreen(
                  ui = ui,
                  mood = displayMood,
                  isPreviewingMood = isPreviewingMood,
                  spokenDraft = null,
                  errorText = null,
                  onDismissError = {},
                  onTapAgent = {},
                  onCyclePreviewMood = {},
                  onOpenProjects = {},
                  onOpenChat = {},
                  onSpeak = {},
                  onCancelDraft = {},
                  onSendDraft = {}
                )
              } else {
                ChatTranscriptScreen(
                  ui = ui,
                  isSpeaking = isSpeaking,
                  swipeToDismissBoxState = swipeState,
                  onReturnToCompanion = onReturnToCompanion,
                  onSpeak = onStartListening,
                  onSendQuickPrompt = onSendQuickPrompt,
                  onReadAloud = onReadReplyAloud,
                  onToggleSpeakLatest = onToggleSpeakLatest,
                  onToggleAutoSpeak = onToggleAutoSpeak
                )
              }
            }
          }
          WatchScreenMode.PROJECTS -> {
            val swipeState = rememberSwipeToDismissBoxState()
            SwipeToDismissBox(
              onDismissed = onReturnToCompanion,
              state = swipeState,
              backgroundScrimColor = Color.Black,
              contentScrimColor = Color.Black,
              backgroundKey = WatchScreenMode.COMPANION,
              contentKey = WatchScreenMode.PROJECTS,
              hasBackground = true
            ) { isBackground ->
              if (isBackground) {
                CompanionStageScreen(
                  ui = ui,
                  mood = displayMood,
                  isPreviewingMood = isPreviewingMood,
                  spokenDraft = null,
                  errorText = null,
                  onDismissError = {},
                  onTapAgent = {},
                  onCyclePreviewMood = {},
                  onOpenProjects = {},
                  onOpenChat = {},
                  onSpeak = {},
                  onCancelDraft = {},
                  onSendDraft = {}
                )
              } else {
                ProjectPickerView(
                  projects = ui.projects,
                  pinnedKey = ui.activeProject?.key,
                  onSelect = onPinProject,
                  onSyncNow = onSyncNow,
                  onBack = onReturnToCompanion
                )
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun CompanionStageScreen(
  ui: WatchUiSnapshot,
  mood: AgentMood,
  isPreviewingMood: Boolean,
  spokenDraft: String?,
  errorText: String?,
  onDismissError: () -> Unit,
  onTapAgent: () -> Unit,
  onCyclePreviewMood: () -> Unit,
  onOpenProjects: () -> Unit,
  onOpenChat: () -> Unit,
  onSpeak: () -> Unit,
  onCancelDraft: () -> Unit,
  onSendDraft: (String) -> Unit
) {
  val active = ui.activeProject
  val pinnedOffline = active == null && !ui.pinnedProjectKey.isNullOrBlank()
  // Keep Project identity distinct from the Agent persona
  val projectLabel = when {
    active != null -> active.projectTitle
    pinnedOffline -> "Pinned offline"
    else -> "Agent"
  }
  val moodLabel = when (mood) {
    AgentMood.LISTENING -> "Listening"
    AgentMood.THINKING -> "Thinking"
    AgentMood.WORKING -> "Working"
    AgentMood.WAITING -> "Needs you"
    AgentMood.DONE -> "Done"
    AgentMood.FAILED -> "Issue"
    AgentMood.IDLE -> active?.statusWord ?: if (pinnedOffline) "Offline" else "Ready"
  }
  val dotColor = when (mood) {
    AgentMood.LISTENING -> Color(0xFF38BDF8)
    AgentMood.THINKING -> Color(0xFFA78BFA)
    AgentMood.WORKING -> Color(0xFF38BDF8)
    AgentMood.WAITING -> Color(0xFFF59E0B)
    AgentMood.DONE -> Color(0xFF22C55E)
    AgentMood.FAILED -> Color(0xFFEF4444)
    AgentMood.IDLE -> Color(0xFFA78BFA)
  }

  val whisperLine = when {
    isPreviewingMood -> null
    !ui.lastStatusLine.isNullOrBlank() && mood != AgentMood.IDLE -> ui.lastStatusLine
    ui.hasUnreadReply && ui.lastReply != null -> ui.lastReply.replyText
    !active?.activeThreadTitle.isNullOrBlank() && mood == AgentMood.WORKING -> active?.activeThreadTitle
    pinnedOffline -> "Pinned project offline — tap Projects"
    else -> null
  }

  Box(modifier = Modifier.fillMaxSize()) {
    // Full-screen pure-OLED living Agent companion
    AlsteadAgentStage(
      mood = mood,
      onTapAgent = onTapAgent,
      modifier = Modifier
        .fillMaxSize()
        .padding(bottom = 14.dp)
    )

    // Subtle top context pill: shows pinned Project + Agent mood (tap to preview moods)
    if (spokenDraft == null) {
      Row(
        modifier = Modifier
          .align(Alignment.TopCenter)
          .padding(top = 11.dp, start = 28.dp, end = 28.dp)
          .clip(RoundedCornerShape(50))
          .background(Color(0x9912151E))
          .border(
            BorderStroke(
              1.dp,
              if (isPreviewingMood) Color(0x8838BDF8) else Color(0x26FFFFFF)
            ),
            RoundedCornerShape(50)
          )
          .clickable { onCyclePreviewMood() }
          .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
      ) {
        Box(
          modifier = Modifier
            .size(6.dp)
            .background(dotColor, CircleShape)
        )
        Text(
          text = if (isPreviewingMood) "Preview · $moodLabel" else "$projectLabel · $moodLabel",
          fontSize = 10.sp,
          fontWeight = FontWeight.Medium,
          color = Color(0xFFE2E8F0),
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
    }

    // Subtle 1-line thread/reply whisper right above the curved dock when active
    if (!errorText.isNullOrBlank() && spokenDraft == null) {
      Box(
        modifier = Modifier
          .align(Alignment.BottomCenter)
          .padding(bottom = 62.dp, start = 24.dp, end = 24.dp)
          .clip(RoundedCornerShape(12.dp))
          .background(Color(0xDD2A1216))
          .border(BorderStroke(1.dp, Color(0x88EF4444)), RoundedCornerShape(12.dp))
          .clickable { onDismissError() }
          .padding(horizontal = 10.dp, vertical = 5.dp)
      ) {
        Text(
          text = errorText,
          fontSize = 10.sp,
          color = Color(0xFFFCA5A5),
          textAlign = TextAlign.Center,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis
        )
      }
    } else if (!whisperLine.isNullOrBlank() && spokenDraft == null) {
      Box(
        modifier = Modifier
          .align(Alignment.BottomCenter)
          .padding(bottom = 60.dp, start = 28.dp, end = 28.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(Color(0x990D1018))
          .clickable { onOpenChat() }
          .padding(horizontal = 8.dp, vertical = 3.dp)
      ) {
        Text(
          text = whisperLine,
          fontSize = 9.sp,
          color = Color(0xFFCBD5E1),
          textAlign = TextAlign.Center,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
    }

    if (spokenDraft != null) {
      val countdownSwipeState = rememberSwipeToDismissBoxState()
      SwipeToDismissBox(
        onDismissed = onCancelDraft,
        state = countdownSwipeState,
        backgroundScrimColor = Color.Transparent,
        contentScrimColor = Color.Black,
        backgroundKey = "countdown_bg",
        contentKey = spokenDraft,
        hasBackground = true
      ) { isBackground ->
        if (!isBackground) {
          AutoSendCountdownOverlay(
            projectTitle = projectLabel,
            transcript = spokenDraft,
            onCancel = onCancelDraft,
            onConfirmSend = { onSendDraft(spokenDraft) }
          )
        }
      }
    } else {
      // Curved 3-icon Meta-Muse-style bottom bezel dock with full 48dp touch targets
      CurvedBottomDock(
        leftContent = {
          DockIconButton(
            iconRes = R.drawable.ic_dock_projects,
            contentDescription = "Switch project",
            badgeColor = Color(0xFFF59E0B),
            showBadge = ui.hasOtherProjectAttention,
            onClick = onOpenProjects
          )
        },
        centerContent = {
          DockIconButton(
            iconRes = R.drawable.ic_dock_chat,
            contentDescription = "Open chat",
            visualSize = 44.dp,
            badgeColor = Color(0xFF38BDF8),
            showBadge = ui.hasUnreadReply,
            onClick = onOpenChat
          )
        },
        rightContent = {
          DockIconButton(
            iconRes = R.drawable.ic_dock_mic,
            contentDescription = "Talk to Agent",
            borderColor = Color(0x6638BDF8),
            onClick = onSpeak
          )
        }
      )
    }
  }
}

@Composable
private fun ChatTranscriptScreen(
  ui: WatchUiSnapshot,
  isSpeaking: Boolean,
  swipeToDismissBoxState: SwipeToDismissBoxState,
  onReturnToCompanion: () -> Unit,
  onSpeak: () -> Unit,
  onSendQuickPrompt: (String) -> Unit,
  onReadAloud: (String) -> Unit,
  onToggleSpeakLatest: (String?) -> Unit,
  onToggleAutoSpeak: (Boolean) -> Unit
) {
  val listState = rememberScalingLazyListState()
  val activeTitle = ui.activeProject?.projectTitle ?: "Agent"
  val latestAgentText = ui.messages.lastOrNull { it.role == "agent" }?.text ?: ui.lastReply?.replyText

  val speakerTint by animateColorAsState(
    targetValue = when {
      isSpeaking -> Color(0xFF38BDF8)
      latestAgentText != null -> Color.White
      else -> Color(0xFF64748B)
    },
    animationSpec = tween(durationMillis = 180),
    label = "speaker_tint"
  )
  val speakerBorder by animateColorAsState(
    targetValue = when {
      isSpeaking -> Color(0xDD38BDF8)
      ui.autoSpeakReplies -> Color(0x7738BDF8)
      else -> Color(0x28FFFFFF)
    },
    animationSpec = tween(durationMillis = 180),
    label = "speaker_border"
  )
  val speakerContainer by animateColorAsState(
    targetValue = if (isSpeaking) Color(0xE60D2436) else Color(0xCC161A24),
    animationSpec = tween(durationMillis = 180),
    label = "speaker_container"
  )

  LaunchedEffect(ui.messages.lastOrNull()?.id, ui.messages.size) {
    if (ui.messages.isNotEmpty()) {
      listState.scrollToItem(ui.messages.size + 1)
    }
  }

  Scaffold(
    positionIndicator = { PositionIndicator(scalingLazyListState = listState) },
    modifier = Modifier
      .fillMaxSize()
      .background(Color.Black)
  ) {
    Box(
      modifier = Modifier
        .fillMaxSize()
        .background(Color.Black)
    ) {
      ScalingLazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        flingBehavior = ScalingLazyColumnDefaults.snapFlingBehavior(state = listState),
        rotaryScrollableBehavior = RotaryScrollableDefaults.behavior(
          scrollableState = listState,
          hapticFeedbackEnabled = true
        ),
        autoCentering = AutoCenteringParams(itemIndex = 0),
        contentPadding = PaddingValues(top = 24.dp, bottom = 78.dp, start = 14.dp, end = 14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        item {
          Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp)
          ) {
            Text(
              text = activeTitle,
              fontSize = 12.sp,
              fontWeight = FontWeight.SemiBold,
              color = Color(0xFFE2E8F0),
              maxLines = 1,
              overflow = TextOverflow.Ellipsis
            )
            CompactChip(
              onClick = { onToggleAutoSpeak(!ui.autoSpeakReplies) },
              label = {
                Text(
                  text = if (ui.autoSpeakReplies) "Auto-speak: On" else "Auto-speak: Off",
                  fontSize = 10.sp,
                  color = if (ui.autoSpeakReplies) Color(0xFF7DD3FC) else Color(0xFF94A3B8)
                )
              },
              colors = ChipDefaults.secondaryChipColors(backgroundColor = Color(0xFF141822))
            )
          }
        }

        // Silent 1-tap quick prompts for meetings / noisy places
        item {
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .edgeSwipeToDismiss(swipeToDismissBoxState)
              .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
          ) {
            QUICK_PROMPTS.forEach { (label, fullPrompt) ->
              Box(
                modifier = Modifier
                  .clip(RoundedCornerShape(50))
                  .background(Color(0xFF171C28))
                  .border(BorderStroke(1.dp, Color(0x3338BDF8)), RoundedCornerShape(50))
                  .clickable { onSendQuickPrompt(fullPrompt) }
                  .padding(horizontal = 10.dp, vertical = 6.dp)
              ) {
                Text(
                  text = label,
                  fontSize = 10.sp,
                  fontWeight = FontWeight.Medium,
                  color = Color(0xFFE2E8F0),
                  maxLines = 1
                )
              }
            }
          }
        }

        if (ui.messages.isEmpty()) {
          item {
            Text(
              text = "Tap the mic or a quick action above to message $activeTitle.",
              fontSize = 12.sp,
              color = Color(0xFF94A3B8),
              textAlign = TextAlign.Center,
              modifier = Modifier.padding(horizontal = 10.dp, vertical = 12.dp)
            )
          }
        } else {
          items(ui.messages, key = { it.id }) { msg ->
            val isUser = msg.role == "user"
            val bubbleShape = RoundedCornerShape(
              topStart = 14.dp,
              topEnd = 14.dp,
              bottomStart = if (isUser) 14.dp else 4.dp,
              bottomEnd = if (isUser) 4.dp else 14.dp
            )
            Column(
              modifier = Modifier.fillMaxWidth(),
              horizontalAlignment = if (isUser) Alignment.End else Alignment.Start
            ) {
              Column(
                modifier = Modifier
                  .fillMaxWidth(0.92f)
                  .clip(bubbleShape)
                  .background(if (isUser) Color(0xFF282042) else Color(0xFF131722))
                  .border(
                    BorderStroke(
                      1.dp,
                      if (isUser) Color(0x44A855F7) else Color(0x3338BDF8)
                    ),
                    bubbleShape
                  )
                  .clickable(enabled = !isUser) { onReadAloud(msg.text) }
                  .padding(horizontal = 10.dp, vertical = 8.dp)
              ) {
                Text(
                  text = if (isUser) "You" else msg.meta,
                  fontSize = 9.sp,
                  color = if (isUser) Color(0xFFC4B5FD) else Color(0xFF7DD3FC),
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis
                )
                Spacer(Modifier.height(2.dp))
                Text(
                  text = msg.text,
                  fontSize = 12.sp,
                  lineHeight = 15.sp,
                  color = Color(0xFFF8FAFC)
                )
              }
            }
          }
        }
      }

      // Bottom fade scrim so scrolled text melts softly behind the curved dock
      Box(
        modifier = Modifier
          .align(Alignment.BottomCenter)
          .fillMaxWidth()
          .height(74.dp)
          .background(
            Brush.verticalGradient(
              colors = listOf(Color.Transparent, Color(0xE6000000), Color.Black)
            )
          )
      )

      // Meta-Muse Chat bottom dock: Speaker (left) · Mini Agent Avatar (center) · Mic (right)
      CurvedBottomDock(
        leftContent = {
          DockIconButton(
            iconRes = R.drawable.ic_dock_speaker,
            contentDescription = if (isSpeaking) "Stop reading aloud" else "Read latest reply aloud",
            iconTint = speakerTint,
            borderColor = speakerBorder,
            containerColor = speakerContainer,
            glowColor = if (isSpeaking) Color(0x5538BDF8) else null,
            onClick = {
              if (isSpeaking || latestAgentText != null) {
                onToggleSpeakLatest(latestAgentText)
              }
            }
          )
        },
        centerContent = {
          Box(
            modifier = Modifier
              .size(48.dp)
              .clip(CircleShape)
              .clickable { onReturnToCompanion() },
            contentAlignment = Alignment.Center
          ) {
            Box(
              modifier = Modifier
                .size(46.dp)
                .clip(CircleShape)
                .background(Color(0xFF0A0D14))
                .border(
                  BorderStroke(
                    1.5.dp,
                    Brush.linearGradient(listOf(Color(0xFFA855F7), Color(0xFF38BDF8)))
                  ),
                  CircleShape
                ),
              contentAlignment = Alignment.Center
            ) {
              Image(
                painter = painterResource(id = R.drawable.alstead_agent_mini),
                contentDescription = "Back to Agent",
                contentScale = ContentScale.Crop,
                modifier = Modifier
                  .size(38.dp)
                  .clip(CircleShape)
              )
            }
          }
        },
        rightContent = {
          DockIconButton(
            iconRes = R.drawable.ic_dock_mic,
            contentDescription = "Talk to Agent",
            borderColor = Color(0x6638BDF8),
            onClick = onSpeak
          )
        }
      )
    }
  }
}

@Composable
private fun CurvedBottomDock(
  leftContent: @Composable () -> Unit,
  centerContent: @Composable () -> Unit,
  rightContent: @Composable () -> Unit
) {
  Box(modifier = Modifier.fillMaxSize()) {
    Box(
      modifier = Modifier
        .align(Alignment.BottomStart)
        .padding(start = 18.dp, bottom = 22.dp)
    ) {
      leftContent()
    }
    Box(
      modifier = Modifier
        .align(Alignment.BottomCenter)
        .padding(bottom = 8.dp)
    ) {
      centerContent()
    }
    Box(
      modifier = Modifier
        .align(Alignment.BottomEnd)
        .padding(end = 18.dp, bottom = 22.dp)
    ) {
      rightContent()
    }
  }
}

/**
 * Guaranteed 48x48 dp Wear OS accessibility touch target wrapping a sleek
 * circular translucent icon button.
 */
@Composable
private fun DockIconButton(
  iconRes: Int,
  contentDescription: String,
  onClick: () -> Unit,
  visualSize: Dp = 40.dp,
  iconTint: Color = Color.White,
  borderColor: Color = Color(0x28FFFFFF),
  containerColor: Color = Color(0xCC161A24),
  glowColor: Color? = null,
  badgeColor: Color = Color(0xFF38BDF8),
  showBadge: Boolean = false
) {
  Box(
    modifier = Modifier
      .size(48.dp)
      .clip(CircleShape)
      .clickable { onClick() },
    contentAlignment = Alignment.Center
  ) {
    if (glowColor != null) {
      Box(
        modifier = Modifier
          .size(visualSize + 8.dp)
          .background(
            brush = Brush.radialGradient(
              colors = listOf(glowColor, Color.Transparent)
            ),
            shape = CircleShape
          )
      )
    }
    Box(contentAlignment = Alignment.Center) {
      Box(
        modifier = Modifier
          .size(visualSize)
          .clip(CircleShape)
          .background(containerColor)
          .border(BorderStroke(1.dp, borderColor), CircleShape),
        contentAlignment = Alignment.Center
      ) {
        Image(
          painter = painterResource(id = iconRes),
          contentDescription = contentDescription,
          colorFilter = ColorFilter.tint(iconTint),
          modifier = Modifier.size(20.dp)
        )
      }
      if (showBadge) {
        Box(
          modifier = Modifier
            .align(Alignment.TopEnd)
            .padding(top = 1.dp, end = 1.dp)
            .size(9.dp)
            .clip(CircleShape)
            .background(badgeColor)
            .border(BorderStroke(1.5.dp, Color.Black), CircleShape)
        )
      }
    }
  }
}

@Composable
private fun AutoSendCountdownOverlay(
  projectTitle: String,
  transcript: String,
  onCancel: () -> Unit,
  onConfirmSend: () -> Unit
) {
  var secondsLeft by remember(transcript) { mutableIntStateOf(3) }

  LaunchedEffect(transcript) {
    while (secondsLeft > 0) {
      delay(1_000L)
      secondsLeft -= 1
    }
    onConfirmSend()
  }

  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(
        Brush.verticalGradient(
          colors = listOf(Color(0x33000000), Color(0xCC000000), Color(0xF5000000))
        )
      ),
    contentAlignment = Alignment.BottomCenter
  ) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 18.dp, vertical = 20.dp),
      horizontalAlignment = Alignment.CenterHorizontally
    ) {
      Text(
        text = "Sending to $projectTitle in ${secondsLeft}s",
        fontSize = 10.sp,
        color = Color(0xFF7DD3FC),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis
      )
      Spacer(Modifier.height(5.dp))
      Text(
        text = "“$transcript”",
        fontSize = 13.sp,
        color = Color(0xFFF8FAFC),
        textAlign = TextAlign.Center,
        maxLines = 3,
        overflow = TextOverflow.Ellipsis
      )
      Spacer(Modifier.height(10.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        CompactChip(
          onClick = onCancel,
          label = { Text("Cancel", fontSize = 11.sp) },
          colors = ChipDefaults.secondaryChipColors(backgroundColor = Color(0xFF262A34))
        )
        CompactChip(
          onClick = onConfirmSend,
          label = { Text("Send", fontSize = 11.sp, color = Color(0xFF0A0C10)) },
          colors = ChipDefaults.primaryChipColors(backgroundColor = Color.White)
        )
      }
    }
  }
}

@Composable
private fun ProjectPickerView(
  projects: List<WatchProject>,
  pinnedKey: String?,
  onSelect: (String) -> Unit,
  onSyncNow: () -> Unit,
  onBack: () -> Unit
) {
  val listState = rememberScalingLazyListState()
  Scaffold(
    positionIndicator = { PositionIndicator(scalingLazyListState = listState) },
    modifier = Modifier
      .fillMaxSize()
      .background(Color.Black)
  ) {
    ScalingLazyColumn(
      state = listState,
      modifier = Modifier
        .fillMaxSize()
        .background(Color.Black),
      flingBehavior = ScalingLazyColumnDefaults.snapFlingBehavior(state = listState),
      rotaryScrollableBehavior = RotaryScrollableDefaults.snapBehavior(
        scrollableState = listState,
        hapticFeedbackEnabled = true
      ),
      autoCentering = AutoCenteringParams(itemIndex = 0),
      contentPadding = PaddingValues(top = 24.dp, bottom = 32.dp, start = 12.dp, end = 12.dp),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      item {
        Text(
          text = "Projects",
          fontSize = 13.sp,
          fontWeight = FontWeight.Bold,
          color = Color(0xFFF8FAFC)
        )
      }
      if (projects.isEmpty()) {
        item {
          Text(
            text = "Open Alstead on your phone to sync projects",
            fontSize = 11.sp,
            color = Color(0xFF94A3B8),
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(10.dp)
          )
        }
      } else {
        items(projects, key = { it.key }) { project ->
          val selected = project.key == pinnedKey
          Chip(
            modifier = Modifier.fillMaxWidth(0.92f),
            onClick = { onSelect(project.key) },
            label = {
              Text(
                text = project.projectTitle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                color = if (selected) Color(0xFF0A0C10) else Color(0xFFF8FAFC)
              )
            },
            secondaryLabel = {
              Text(
                text = "${project.statusWord} · ${project.computerLabel}",
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                color = if (selected) Color(0xFF1F2430) else Color(0xFF94A3B8)
              )
            },
            colors = if (selected) {
              ChipDefaults.primaryChipColors(backgroundColor = Color.White)
            } else {
              ChipDefaults.secondaryChipColors(backgroundColor = Color(0xFF151923))
            }
          )
        }
      }
      item {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          CompactChip(
            onClick = onSyncNow,
            label = { Text("Sync now", fontSize = 10.sp, color = Color(0xFF7DD3FC)) },
            colors = ChipDefaults.secondaryChipColors(backgroundColor = Color(0xFF161C2B))
          )
          CompactChip(
            onClick = onBack,
            label = { Text("Back", fontSize = 10.sp) },
            colors = ChipDefaults.secondaryChipColors(backgroundColor = Color(0xFF262A34))
          )
        }
      }
    }
  }
}
