package expo.modules.t3voiceambient

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AmbientWidgetStoreTest {
  @Test
  fun parsesProjectsAndResolvesPinnedOrFallbackProject() {
    val json = """
      {
        "projects": [
          {
            "key": "env1::proj_alstead",
            "environmentId": "env1",
            "projectId": "proj_alstead",
            "projectTitle": "Alstead",
            "computerLabel": "MacBook Pro",
            "activeThreadId": "thread_9",
            "activeThreadTitle": "Phone foldable work",
            "statusWord": "Working",
            "statusTone": "working",
            "subtitle": "Running Gradle build"
          },
          {
            "key": "env1::proj_booth",
            "environmentId": "env1",
            "projectId": "proj_booth",
            "projectTitle": "Booth",
            "computerLabel": "MacBook Pro",
            "activeThreadId": null,
            "activeThreadTitle": null,
            "statusWord": "Idle",
            "statusTone": "idle",
            "subtitle": "Tap Speak to start a thread"
          }
        ]
      }
    """.trimIndent()

    val projects = AmbientWidgetStore.parseProjects(json)
    assertEquals(2, projects.size)
    assertEquals("Alstead", projects[0].projectTitle)
    assertEquals("thread_9", projects[0].activeThreadId)
    assertNull(projects[1].activeThreadId)

    val pinned = AmbientWidgetStore.resolveProjectForWidget(projects, "env1::proj_booth")
    assertEquals("Booth", pinned?.projectTitle)

    val fallback = AmbientWidgetStore.resolveProjectForWidget(projects, "env1::deleted_proj")
    assertEquals("Alstead", fallback?.projectTitle)
  }

  @Test
  fun handlesEmptyMalformedJsonAndBlankSubtitleDefaults() {
    assertTrue(AmbientWidgetStore.parseProjects(null).isEmpty())
    assertTrue(AmbientWidgetStore.parseProjects("").isEmpty())
    assertTrue(AmbientWidgetStore.parseProjects("{not valid json").isEmpty())
    assertNull(AmbientWidgetStore.resolveProjectForWidget(emptyList(), "env1::proj_alstead"))

    val json = """
      {
        "projects": [
          {
            "key": "env1::proj_blank",
            "environmentId": "env1",
            "projectId": "proj_blank",
            "projectTitle": "Alstead",
            "computerLabel": "",
            "activeThreadId": null,
            "activeThreadTitle": "",
            "statusWord": "",
            "statusTone": "",
            "subtitle": "   "
          },
          {
            "key": "",
            "environmentId": "env1",
            "projectId": "proj_bad",
            "projectTitle": "Invalid"
          }
        ]
      }
    """.trimIndent()

    val projects = AmbientWidgetStore.parseProjects(json)
    assertEquals(1, projects.size)
    assertEquals("Computer", projects[0].computerLabel)
    assertNull(projects[0].activeThreadId)
    assertNull(projects[0].activeThreadTitle)
    assertEquals("Idle", projects[0].statusWord)
    assertEquals("idle", projects[0].statusTone)
    assertEquals("Tap Speak to talk to this project", projects[0].subtitle)
  }

  @Test
  fun deduplicatesAndCapsPendingWatchPromptQueue() {
    var queueJson: String? = "corrupt-json"
    for (i in 1..12) {
      val payload = JSONObject()
        .put("clientMessageId", "w_$i")
        .put("transcript", "Prompt $i")
        .toString()
      queueJson = AmbientWidgetStore.appendPendingPromptJson(queueJson, payload)
    }
    // Duplicate w_12 should replace rather than double-enqueue.
    val dupPayload = JSONObject()
      .put("clientMessageId", "w_12")
      .put("transcript", "Prompt 12 updated")
      .toString()
    queueJson = AmbientWidgetStore.appendPendingPromptJson(queueJson, dupPayload)
    queueJson = AmbientWidgetStore.appendPendingPromptJson(queueJson, "   ")

    val drained = AmbientWidgetStore.parsePendingPromptQueue(queueJson)
    assertEquals(10, drained.size)
    assertEquals("w_3", JSONObject(drained.first()).getString("clientMessageId"))
    assertEquals("Prompt 12 updated", JSONObject(drained.last()).getString("transcript"))
  }

  @Test
  fun resolvesDefaultSchemeAndValidatesPerPackageVariant() {
    assertEquals(
      "alstead",
      AmbientWidgetStore.defaultSchemeForPackage("com.asaltyvet.alstead")
    )
    assertEquals(
      "alstead-preview",
      AmbientWidgetStore.defaultSchemeForPackage("com.asaltyvet.alstead.preview")
    )
    assertEquals(
      "alstead-dev",
      AmbientWidgetStore.defaultSchemeForPackage("com.asaltyvet.alstead.dev")
    )

    assertTrue(
      AmbientWidgetStore.isSchemeValidForPackage("alstead", "com.asaltyvet.alstead")
    )
    assertTrue(
      !AmbientWidgetStore.isSchemeValidForPackage("alstead-preview", "com.asaltyvet.alstead")
    )
    assertTrue(
      AmbientWidgetStore.isSchemeValidForPackage(
        "alstead-preview",
        "com.asaltyvet.alstead.preview"
      )
    )
  }
}
