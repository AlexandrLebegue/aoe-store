package dev.proxboss.aoestore.data

import org.json.JSONObject

data class BugReportDeviceInfo(
    val manufacturer: String,
    val model: String,
    val androidVersion: String,
    val sdkInt: Int,
    val storeVersion: String,
    val storeVersionCode: Int,
    val locale: String,
)

data class BugReportAgentInfo(
    val status: String,
    val sessionId: String? = null,
    val error: String? = null,
    val existingReportId: String? = null,
)

data class BugReportSubmission(
    val id: String,
    val duplicate: Boolean,
    val status: String,
    val imageUrl: String?,
    val reportUrl: String?,
    val agent: BugReportAgentInfo?,
)

object BugReportMetaBuilder {

    fun buildJson(
        message: String,
        appSlug: String,
        appVersion: String?,
        versionCode: Int?,
        device: BugReportDeviceInfo?,
    ): String {
        val root = JSONObject()
        root.put("kind", "manual")
        root.put("message", message)
        root.put("app", appSlug)
        if (!appVersion.isNullOrBlank()) root.put("appVersion", appVersion)
        if (versionCode != null && versionCode > 0) root.put("versionCode", versionCode)
        if (device != null) {
            root.put(
                "device",
                JSONObject().apply {
                    put("manufacturer", device.manufacturer)
                    put("model", device.model)
                    put("android", device.androidVersion)
                    put("sdkInt", device.sdkInt)
                    put("storeVersion", device.storeVersion)
                    put("storeVersionCode", device.storeVersionCode)
                    put("locale", device.locale)
                },
            )
        }
        return root.toString()
    }
}

object BugReportParser {

    fun parseSubmission(json: String): BugReportSubmission {
        val root = JSONObject(json)
        val agent = root.optJSONObject("agent")?.let { agentJson ->
            BugReportAgentInfo(
                status = agentJson.optString("status", "unknown"),
                sessionId = agentJson.optString("sessionId").takeIf { it.isNotBlank() },
                error = agentJson.optString("error").takeIf { it.isNotBlank() },
                existingReportId = agentJson.optString("existingReportId").takeIf { it.isNotBlank() },
            )
        }
        return BugReportSubmission(
            id = root.optString("id"),
            duplicate = root.optBoolean("duplicate", false),
            status = root.optString("status", "received"),
            imageUrl = root.optString("imageUrl").takeIf { it.isNotBlank() },
            reportUrl = root.optString("reportUrl").takeIf { it.isNotBlank() },
            agent = agent,
        )
    }
}
