package dev.proxboss.aoestore.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BugReportParserTest {

    @Test
    fun `construit le meta JSON avec le texte, l app et l appareil`() {
        val json = BugReportMetaBuilder.buildJson(
            message = "Le bouton plante",
            appSlug = "aoe-store",
            appVersion = "1.0.4",
            versionCode = 5,
            device = BugReportDeviceInfo(
                manufacturer = "Google",
                model = "Pixel 8",
                androidVersion = "15",
                sdkInt = 35,
                storeVersion = "1.0.4",
                storeVersionCode = 5,
                locale = "fr-FR",
            ),
        )
        val root = JSONObject(json)
        assertEquals("manual", root.getString("kind"))
        assertEquals("Le bouton plante", root.getString("message"))
        assertEquals("aoe-store", root.getString("app"))
        assertEquals("1.0.4", root.getString("appVersion"))
        assertEquals(5, root.getInt("versionCode"))
        val device = root.getJSONObject("device")
        assertEquals("Pixel 8", device.getString("model"))
        assertEquals("15", device.getString("android"))
        assertEquals(35, device.getInt("sdkInt"))
        assertEquals("fr-FR", device.getString("locale"))
    }

    @Test
    fun `parse la reponse de signalement avec agent demarre`() {
        val submission = BugReportParser.parseSubmission(
            """
            {
              "id": "r1",
              "duplicate": false,
              "status": "agent_started",
              "imageUrl": "/api/bugreports/r1/image",
              "reportUrl": "/api/bugreports/r1",
              "agent": {
                "status": "started",
                "sessionId": "sess-1",
                "projectPath": "/home/dev/projects/aoe-store"
              }
            }
            """.trimIndent(),
        )
        assertEquals("r1", submission.id)
        assertFalse(submission.duplicate)
        assertEquals("agent_started", submission.status)
        assertEquals("/api/bugreports/r1/image", submission.imageUrl)
        assertEquals("/api/bugreports/r1", submission.reportUrl)
        assertEquals("started", submission.agent?.status)
        assertEquals("sess-1", submission.agent?.sessionId)
        assertNull(submission.agent?.error)
    }

    @Test
    fun `parse un doublon et une erreur d agent`() {
        val submission = BugReportParser.parseSubmission(
            """
            {
              "id": "r2",
              "duplicate": true,
              "status": "agent_failed",
              "agent": {
                "status": "failed",
                "error": "Projet introuvable",
                "existingReportId": "r1"
              }
            }
            """.trimIndent(),
        )
        assertTrue(submission.duplicate)
        assertEquals("r2", submission.id)
        assertEquals("failed", submission.agent?.status)
        assertEquals("Projet introuvable", submission.agent?.error)
        assertEquals("r1", submission.agent?.existingReportId)
        assertNull(submission.imageUrl)
    }
}
