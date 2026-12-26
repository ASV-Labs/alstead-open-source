package com.asaltyvet.alstead.wear

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

private class FakeWatchPrefsStore : WatchPrefsStore {
  private val strings = ConcurrentHashMap<String, String>()
  private val booleans = ConcurrentHashMap<String, Boolean>()

  override fun getString(key: String): String? = strings[key]
  override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
    booleans[key] ?: defaultValue

  override fun putString(key: String, value: String) {
    strings[key] = value
  }

  override fun putBoolean(key: String, value: Boolean) {
    booleans[key] = value
  }
}

class WatchAmbientStoreTest {
  @Before
  fun setUp() {
    WatchAmbientStore.resetForTest()
  }

  private fun stateJsonWithTone(tone: String, word: String = tone): String = """
    {
      "projects": [
        {
          "key": "env1::p1",
          "environmentId": "env1",
          "projectId": "p1",
          "projectTitle": "Alstead",
          "computerLabel": "MacBook",
          "activeThreadId": "t42",
          "activeThreadTitle": "Fix watch sync",
          "statusWord": "$word",
          "statusTone": "$tone",
          "subtitle": "Running build"
        },
        {
          "key": "env1::p2",
          "environmentId": "env1",
          "projectId": "p2",
          "projectTitle": "Booth",
          "computerLabel": "MacBook",
          "activeThreadId": null,
          "activeThreadTitle": null,
          "statusWord": "Idle",
          "statusTone": "idle",
          "subtitle": "Ready"
        }
      ]
    }
  """.trimIndent()
  @Test
  fun parsesProjectsPinsChoiceAndBuildsVoicePromptPayload() {
    val stateJson = """
      {
        "projects": [
          {
            "key": "env1::p1",
            "environmentId": "env1",
            "projectId": "p1",
            "projectTitle": "Alstead",
            "computerLabel": "MacBook",
            "activeThreadId": "t42",
            "statusWord": "Working",
            "statusTone": "working",
            "subtitle": "Running build"
          },
          {
            "key": "env1::p2",
            "environmentId": "env1",
            "projectId": "p2",
            "projectTitle": "Booth",
            "computerLabel": "MacBook",
            "activeThreadId": null,
            "statusWord": "Idle",
            "statusTone": "idle",
            "subtitle": "Ready"
          }
        ]
      }
    """.trimIndent()

    val projects = WatchAmbientStore.parseProjects(stateJson)
    assertEquals(2, projects.size)
    val active = WatchAmbientStore.resolveProject(projects, "env1::p1")
    assertEquals("Alstead", active?.projectTitle)

    val promptJson = WatchAmbientStore.buildVoicePromptPayload("w_1", active, "Check the tests")
    val parsed = JSONObject(promptJson)
    assertEquals("w_1", parsed.getString("clientMessageId"))
    assertEquals("env1", parsed.getString("environmentId"))
    assertEquals("p1", parsed.getString("projectId"))
    assertEquals("t42", parsed.getString("threadId"))
    assertEquals("Check the tests", parsed.getString("transcript"))
  }

  @Test
  fun resolvesEffectiveMoodFromProjectStatusAndTransientOverride() {
    val workingProject = WatchProject(
      key = "env1::p1",
      environmentId = "env1",
      projectId = "p1",
      projectTitle = "Alstead",
      computerLabel = "MacBook",
      activeThreadId = "t1",
      statusWord = "Working",
      statusTone = "working",
      subtitle = "Typing"
    )
    val base = WatchUiSnapshot(
      projects = listOf(workingProject),
      pinnedProjectKey = workingProject.key
    )
    assertEquals(AgentMood.WORKING, base.effectiveMood)
    assertEquals(AgentMood.THINKING, base.copy(transientMood = AgentMood.THINKING).effectiveMood)
    assertEquals(AgentMood.DONE, base.copy(transientMood = AgentMood.DONE).effectiveMood)
    assertEquals(AgentMood.IDLE, WatchUiSnapshot().effectiveMood)

    val waitingProject = workingProject.copy(
      key = "env1::p2",
      projectId = "p2",
      projectTitle = "Booth",
      statusWord = "Needs you",
      statusTone = "waiting"
    )
    val multi = WatchUiSnapshot(
      projects = listOf(workingProject, waitingProject),
      pinnedProjectKey = workingProject.key
    )
    assertEquals(true, multi.hasOtherProjectAttention)
    assertEquals(false, multi.copy(pinnedProjectKey = waitingProject.key).hasOtherProjectAttention)
  }

  @Test
  fun rehydrateDoesNotWipeLiveUnreadReplyTransientMoodOrStatusLine() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.hydrateWithStore(prefs)
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("working", "Working"))
    WatchAmbientStore.saveReplyWithStore(
      prefs,
      WatchReply(
        projectTitle = "Alstead",
        threadTitle = "Fix watch sync",
        statusWord = "Done",
        replyText = "All unit tests pass.",
        receivedAt = 1_700_000_000_000L
      )
    )

    // Simulates AlsteadTalkTileService / AlsteadComplicationService calling hydrate(this)
    // right after refreshWatchSurfaces().
    WatchAmbientStore.hydrateWithStore(prefs)

    val snapshot = WatchAmbientStore.state.value
    assertTrue(snapshot.hasUnreadReply)
    assertEquals(AgentMood.DONE, snapshot.transientMood)
    assertEquals("Alstead · Done", snapshot.lastStatusLine)
    assertEquals("All unit tests pass.", snapshot.lastReply?.replyText)
  }

  @Test
  fun persistsUnreadReplyAcrossColdRestartAndClearsOnMarkRead() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.saveReplyWithStore(
      prefs,
      WatchReply(
        projectTitle = "Alstead",
        threadTitle = "Fix watch sync",
        statusWord = "Done",
        replyText = "Deployed cleanly.",
        receivedAt = 1_700_000_001_000L
      )
    )
    assertTrue(WatchAmbientStore.state.value.hasUnreadReply)

    // Simulate cold process restart.
    WatchAmbientStore.resetForTest()
    WatchAmbientStore.hydrateWithStore(prefs)
    assertTrue(WatchAmbientStore.state.value.hasUnreadReply)
    assertEquals("Deployed cleanly.", WatchAmbientStore.state.value.lastReply?.replyText)

    // Opening chat clears both in-memory and persisted unread state.
    WatchAmbientStore.markRepliesRead()
    assertFalse(WatchAmbientStore.state.value.hasUnreadReply)

    WatchAmbientStore.resetForTest()
    WatchAmbientStore.hydrateWithStore(prefs)
    assertFalse(WatchAmbientStore.state.value.hasUnreadReply)
  }

  @Test
  fun coldSaveReplyHydratesFirstAndPreservesExistingChatHistory() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.appendUserMessageWithStore(prefs, "Alstead", "Run the tests")
    assertEquals(1, WatchAmbientStore.state.value.messages.size)

    // Simulate cold background wakeup in WatchDataLayerListenerService before MainActivity opens.
    WatchAmbientStore.resetForTest()
    WatchAmbientStore.saveReplyWithStore(
      prefs,
      WatchReply(
        projectTitle = "Alstead",
        threadTitle = "Tests",
        statusWord = "Done",
        replyText = "All 12 tests passed.",
        receivedAt = 1_700_000_002_000L
      )
    )

    val messages = WatchAmbientStore.state.value.messages
    assertEquals(2, messages.size)
    assertEquals("Run the tests", messages[0].text)
    assertEquals("All 12 tests passed.", messages[1].text)
  }

  @Test
  fun saveAmbientStateClearsStaleWorkingOrThinkingMoodWhenProjectTransitionsOutOfWorking() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("working", "Working"))
    WatchAmbientStore.setTransientMood(AgentMood.WORKING)
    WatchAmbientStore.updateStatusLine("Working on Alstead")

    // Transition from working -> idle must clear stale WORKING mood and working status line.
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("idle", "Idle"))
    assertNull(WatchAmbientStore.state.value.transientMood)
    assertNull(WatchAmbientStore.state.value.lastStatusLine)
    assertEquals(AgentMood.IDLE, WatchAmbientStore.state.value.effectiveMood)

    // Transition from working -> waiting must clear stale THINKING mood.
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("working", "Working"))
    WatchAmbientStore.setTransientMood(AgentMood.THINKING)
    WatchAmbientStore.updateStatusLine("Thinking…")
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("waiting", "Needs you"))
    assertNull(WatchAmbientStore.state.value.transientMood)
    assertNull(WatchAmbientStore.state.value.lastStatusLine)
    assertEquals(AgentMood.WAITING, WatchAmbientStore.state.value.effectiveMood)

    // Transition from working -> failed must clear stale WORKING mood.
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("working", "Working"))
    WatchAmbientStore.setTransientMood(AgentMood.WORKING)
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("failed", "Failed"))
    assertNull(WatchAmbientStore.state.value.transientMood)
    assertEquals(AgentMood.FAILED, WatchAmbientStore.state.value.effectiveMood)

    // Transition from working -> done must clear stale WORKING mood.
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("working", "Working"))
    WatchAmbientStore.setTransientMood(AgentMood.WORKING)
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("done", "Done"))
    assertNull(WatchAmbientStore.state.value.transientMood)
    assertEquals(AgentMood.DONE, WatchAmbientStore.state.value.effectiveMood)
  }

  @Test
  fun saveAmbientStatePreservesDoneCelebrationMoodAndUnchangedIdleThinking() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("idle", "Idle"))

    // An unchanged idle snapshot arriving right after dispatch must not wipe THINKING.
    WatchAmbientStore.setTransientMood(AgentMood.THINKING)
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("idle", "Idle"))
    assertEquals(AgentMood.THINKING, WatchAmbientStore.state.value.transientMood)

    // Once a real DONE reply lands, an incoming idle snapshot must keep DONE celebration intact.
    WatchAmbientStore.saveReplyWithStore(
      prefs,
      WatchReply("Alstead", "Sync", "Done", "Fixed it.", 1_700_000_003_000L)
    )
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("idle", "Idle"))
    assertEquals(AgentMood.DONE, WatchAmbientStore.state.value.transientMood)
    assertEquals("Alstead · Done", WatchAmbientStore.state.value.lastStatusLine)
  }

  @Test
  fun pinProjectClearsStaleTransientMoodWhenSwitchingToAnotherProject() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("idle", "Idle"))
    WatchAmbientStore.pinProjectWithStore(prefs, "env1::p1")
    WatchAmbientStore.setTransientMood(AgentMood.WORKING)
    WatchAmbientStore.updateStatusLine("Working on Alstead")

    WatchAmbientStore.pinProjectWithStore(prefs, "env1::p2")
    assertEquals("env1::p2", WatchAmbientStore.state.value.pinnedProjectKey)
    assertNull(WatchAmbientStore.state.value.transientMood)
    assertNull(WatchAmbientStore.state.value.lastStatusLine)
  }

  @Test
  fun tracksRepliedClientMessageIdsToIgnoreLatePromptAcks() {
    assertFalse(WatchAmbientStore.hasReplyForClientMessageId("w_99"))
    WatchAmbientStore.recordRepliedClientMessageId("w_99")
    assertTrue(WatchAmbientStore.hasReplyForClientMessageId("w_99"))
    assertFalse(WatchAmbientStore.hasReplyForClientMessageId(null))
  }

  @Test
  fun parseProjectsHandlesNullActiveThreadFieldsCleanly() {
    val projects = WatchAmbientStore.parseProjects(stateJsonWithTone("idle", "Idle"))
    assertEquals(2, projects.size)
    assertNull(projects[1].activeThreadId)
    assertNull(projects[1].activeThreadTitle)
  }

  @Test
  fun sec022SaveAmbientStateStripsUnknownTokensAndSecretsBeforePersisting() {
    val prefs = FakeWatchPrefsStore()
    val payloadWithSecrets = """
      {
        "accessToken": "eyJ_secret_access_token",
        "refreshToken": "rt_secret_refresh_token",
        "authorization": "Bearer super-secret-jwt",
        "cookie": "session=secret_cookie",
        "projects": [
          {
            "key": "env1::p1",
            "environmentId": "env1",
            "projectId": "p1",
            "projectTitle": "Alstead",
            "computerLabel": "MacBook",
            "activeThreadId": "t42",
            "activeThreadTitle": "Hardening",
            "statusWord": "Idle",
            "statusTone": "idle",
            "subtitle": "Ready",
            "apiKey": "sk-live-secret-key",
            "token": "nested-secret-token"
          }
        ]
      }
    """.trimIndent()

    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, payloadWithSecrets)

    val persisted = prefs.getString(WatchAmbientStore.KEY_STATE_JSON)
    assertNotNull(persisted)
    val raw = persisted!!
    assertFalse(raw.contains("eyJ_secret_access_token"))
    assertFalse(raw.contains("rt_secret_refresh_token"))
    assertFalse(raw.contains("super-secret-jwt"))
    assertFalse(raw.contains("secret_cookie"))
    assertFalse(raw.contains("sk-live-secret-key"))
    assertFalse(raw.contains("nested-secret-token"))
    assertFalse(raw.contains("accessToken"))
    assertFalse(raw.contains("refreshToken"))
    assertFalse(raw.contains("apiKey"))

    // Allowlisted project metadata round-trips cleanly.
    val reparsed = WatchAmbientStore.parseProjects(raw)
    assertEquals(1, reparsed.size)
    assertEquals("Alstead", reparsed[0].projectTitle)
    assertEquals("t42", reparsed[0].activeThreadId)
  }

  @Test
  fun applyPromptAckIfNotRepliedIsAtomicAndIgnoresLateAckAfterReply() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.hydrateWithStore(prefs)

    // Before reply: TARGET_OFFLINE ack applies cleanly.
    val appliedOffline = WatchAmbientStore.applyPromptAckIfNotReplied(
      clientMessageId = "w_offline",
      statusLine = "Selected computer is offline — nothing was sent.",
      mood = AgentMood.FAILED
    )
    assertTrue(appliedOffline)
    assertEquals(
      "Selected computer is offline — nothing was sent.",
      WatchAmbientStore.state.value.lastStatusLine
    )
    assertEquals(AgentMood.FAILED, WatchAmbientStore.state.value.transientMood)

    // Reply arrives first for w_fast.
    WatchAmbientStore.recordAndSaveReplyWithStore(
      prefs,
      "w_fast",
      WatchReply("Alstead", "Deploy", "Done", "Shipped cleanly.", 1_700_000_009_000L)
    )

    // Late PROMPT_ACK for w_fast must NOT overwrite DONE mood or status line.
    val appliedLate = WatchAmbientStore.applyPromptAckIfNotReplied(
      clientMessageId = "w_fast",
      statusLine = "Working on Alstead",
      mood = AgentMood.WORKING
    )
    assertFalse(appliedLate)
    assertEquals(AgentMood.DONE, WatchAmbientStore.state.value.transientMood)
    assertEquals("Alstead · Done", WatchAmbientStore.state.value.lastStatusLine)
  }

  @Test
  fun concurrentStateMutationsAcrossBinderThreadsDoNotLoseUpdates() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.hydrateWithStore(prefs)
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("idle", "Idle"))

    val threadCount = 6
    val executor = Executors.newFixedThreadPool(threadCount)
    val startLatch = CountDownLatch(1)
    val doneLatch = CountDownLatch(threadCount)
    val errors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()

    try {
      // 2 threads appending 10 user messages each (total 20, capped at 20).
      repeat(2) { worker ->
        executor.execute {
          try {
            startLatch.await()
            for (i in 1..10) {
              WatchAmbientStore.appendUserMessageWithStore(prefs, "Alstead", "msg_${worker}_$i")
            }
          } catch (t: Throwable) {
            errors.add(t)
          } finally {
            doneLatch.countDown()
          }
        }
      }
      // 2 threads flipping transientMood and statusLine concurrently.
      executor.execute {
        try {
          startLatch.await()
          repeat(100) {
            WatchAmbientStore.setTransientMood(AgentMood.WORKING)
            WatchAmbientStore.setTransientMood(AgentMood.THINKING)
          }
        } catch (t: Throwable) {
          errors.add(t)
        } finally {
          doneLatch.countDown()
        }
      }
      executor.execute {
        try {
          startLatch.await()
          repeat(100) { idx ->
            WatchAmbientStore.updateStatusLine("status_$idx")
          }
        } catch (t: Throwable) {
          errors.add(t)
        } finally {
          doneLatch.countDown()
        }
      }
      // 2 threads toggling autoSpeak and pinning projects concurrently.
      executor.execute {
        try {
          startLatch.await()
          repeat(50) { idx ->
            WatchAmbientStore.setAutoSpeakWithStore(prefs, idx % 2 == 0)
          }
        } catch (t: Throwable) {
          errors.add(t)
        } finally {
          doneLatch.countDown()
        }
      }
      executor.execute {
        try {
          startLatch.await()
          repeat(50) { idx ->
            WatchAmbientStore.pinProjectWithStore(prefs, if (idx % 2 == 0) "env1::p1" else "env1::p2")
          }
        } catch (t: Throwable) {
          errors.add(t)
        } finally {
          doneLatch.countDown()
        }
      }

      startLatch.countDown()
      assertTrue(doneLatch.await(15, TimeUnit.SECONDS))
    } finally {
      executor.shutdownNow()
    }

    assertTrue("Unexpected concurrency errors: $errors", errors.isEmpty())
    val snapshot = WatchAmbientStore.state.value
    // All 20 appended messages must be preserved without any lost message updates!
    assertEquals(20, snapshot.messages.size)
    assertEquals(20, snapshot.messages.map { it.text }.toSet().size)
    assertEquals(2, snapshot.projects.size)
  }

  @Test
  fun resolveProjectReturnsNullWhenPinnedProjectIsMissingInsteadOfFallingBack() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.pinProjectWithStore(prefs, "env1::missing")
    WatchAmbientStore.saveAmbientStateJsonWithStore(prefs, stateJsonWithTone("idle", "Idle"))

    val projects = WatchAmbientStore.state.value.projects
    assertEquals(2, projects.size)
    assertNull(WatchAmbientStore.resolveProject(projects, "env1::missing"))
    assertNull(WatchAmbientStore.state.value.activeProject)
    // Unpinned watches still default to the first synced project.
    assertEquals("env1::p1", WatchAmbientStore.resolveProject(projects, null)?.key)
  }

  @Test
  fun transitionIfCurrentMoodDoesNotOverwriteAckReplyOrNewerPrompt() {
    val prefs = FakeWatchPrefsStore()
    WatchAmbientStore.hydrateWithStore(prefs)

    // Delayed THINKING -> WORKING transition must not overwrite TARGET_OFFLINE ack.
    WatchAmbientStore.beginPromptDispatch("w_1", "Thinking…")
    WatchAmbientStore.applyPromptAckIfNotReplied(
      clientMessageId = "w_1",
      statusLine = "Selected computer is offline — nothing was sent.",
      mood = AgentMood.FAILED
    )
    assertFalse(
      WatchAmbientStore.transitionIfCurrentMood(
        expectedMood = AgentMood.THINKING,
        nextMood = AgentMood.WORKING,
        nextStatusLine = "Working on Alstead",
        clientMessageId = "w_1"
      )
    )
    assertFalse(WatchAmbientStore.updateStatusLineIfCurrentPrompt("w_1", "Sent to Alstead"))
    assertEquals(AgentMood.FAILED, WatchAmbientStore.state.value.transientMood)
    assertEquals(
      "Selected computer is offline — nothing was sent.",
      WatchAmbientStore.state.value.lastStatusLine
    )

    // Delayed transition from an earlier prompt must not touch a newer prompt.
    WatchAmbientStore.beginPromptDispatch("w_2", "Thinking…")
    WatchAmbientStore.beginPromptDispatch("w_3", "Thinking…")
    assertFalse(
      WatchAmbientStore.transitionIfCurrentMood(
        expectedMood = AgentMood.THINKING,
        nextMood = AgentMood.WORKING,
        nextStatusLine = "Working on Old",
        clientMessageId = "w_2"
      )
    )
    assertTrue(
      WatchAmbientStore.transitionIfCurrentMood(
        expectedMood = AgentMood.THINKING,
        nextMood = AgentMood.WORKING,
        nextStatusLine = "Working on New",
        clientMessageId = "w_3"
      )
    )
    assertEquals(AgentMood.WORKING, WatchAmbientStore.state.value.transientMood)
    assertEquals("Working on New", WatchAmbientStore.state.value.lastStatusLine)
  }
}
