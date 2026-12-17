package dev.proxboss.aoestore.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

class StoreApi(private val client: OkHttpClient) {

    suspend fun health(baseUrl: String): Health {
        val payload = getJson(UrlMapper.health(baseUrl))
        return Health(
            status = payload.optString("status", "ok"),
            apps = payload.optInt("apps", 0),
        )
    }

    suspend fun catalog(baseUrl: String): CatalogPayload {
        val raw = get(UrlMapper.catalog(baseUrl))
        return CatalogPayload(CatalogParser.parseCatalog(raw), raw)
    }

    suspend fun appDetail(baseUrl: String, slug: String): AppDetail {
        return CatalogParser.parseDetail(get(UrlMapper.app(baseUrl, slug)))
    }

    suspend fun submitBugReport(
        baseUrl: String,
        metaJson: String,
        imageBytes: ByteArray,
        fileName: String = "capture.jpg",
        mimeType: String = "image/jpeg",
    ): BugReportSubmission = withContext(Dispatchers.IO) {
        val body = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("meta", metaJson)
            .addFormDataPart("image", fileName, imageBytes.toRequestBody(mimeType.toMediaType()))
            .build()
        val request = Request.Builder()
            .url(UrlMapper.bugReports(baseUrl))
            .header("Accept", "application/json")
            .post(body)
            .build()
        client.newCall(request).execute().use { response ->
            val raw = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val message = runCatching {
                    JSONObject(raw).optJSONObject("error")?.optString("message")
                }.getOrNull()
                throw ApiException(
                    response.code,
                    message?.takeIf { it.isNotBlank() } ?: "Le serveur a répondu HTTP ${response.code}",
                )
            }
            BugReportParser.parseSubmission(raw)
        }
    }

    private suspend fun getJson(url: String): JSONObject = JSONObject(get(url))

    private suspend fun get(url: String): String = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .build()
        client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val message = runCatching {
                    JSONObject(body).optJSONObject("error")?.optString("message")
                }.getOrNull()
                throw ApiException(
                    response.code,
                    message?.takeIf { it.isNotBlank() } ?: "Le serveur a répondu HTTP ${response.code}",
                )
            }
            body
        }
    }
}
