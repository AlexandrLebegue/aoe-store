package dev.proxboss.aoestore.ui

import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.proxboss.aoestore.BuildConfig
import dev.proxboss.aoestore.data.ApiException
import dev.proxboss.aoestore.data.BugReportDeviceInfo
import dev.proxboss.aoestore.data.BugReportImagePreparer
import dev.proxboss.aoestore.data.BugReportMetaBuilder
import dev.proxboss.aoestore.data.BugReportSubmission
import dev.proxboss.aoestore.data.SettingsStore
import dev.proxboss.aoestore.data.StoreRepository
import java.io.IOException
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class BugReportUiState(
    val slug: String = "aoe-store",
    val serverUrl: String = "",
    val appName: String? = null,
    val appVersion: String? = null,
    val appVersionCode: Int? = null,
    val appIconUrl: String? = null,
    val isLoadingApp: Boolean = true,
    val message: String = "",
    val preview: Bitmap? = null,
    val isPreparingImage: Boolean = false,
    val isSubmitting: Boolean = false,
    val error: String? = null,
    val result: BugReportSubmission? = null,
)

class BugReportViewModel(
    private val repository: StoreRepository,
    private val settings: SettingsStore,
    private val imagePreparer: BugReportImagePreparer,
    private val slug: String,
) : ViewModel() {

    private val _state = MutableStateFlow(BugReportUiState(slug = slug))
    val state: StateFlow<BugReportUiState> = _state.asStateFlow()

    private var preparedBytes: ByteArray? = null
    private var imageJob: Job? = null

    init {
        viewModelScope.launch {
            settings.serverUrl.collectLatest { url ->
                _state.update { it.copy(serverUrl = url) }
            }
        }
        loadAppInfo()
    }

    private fun loadAppInfo() {
        viewModelScope.launch {
            try {
                val serverUrl = settings.serverUrl.first()
                val detail = repository.appDetail(serverUrl, slug)
                val version = detail.latestVersion?.version ?: detail.versions.firstOrNull()?.version
                val versionCode =
                    detail.latestVersion?.versionCode ?: detail.versions.firstOrNull()?.versionCode
                _state.update {
                    it.copy(
                        appName = detail.name,
                        appVersion = version,
                        appVersionCode = versionCode,
                        appIconUrl = detail.iconUrl,
                        isLoadingApp = false,
                    )
                }
            } catch (_: Exception) {
                _state.update { current ->
                    current.copy(
                        appName = current.appName ?: slug,
                        appVersion = current.appVersion ?: storeVersionFallback(),
                        appVersionCode = current.appVersionCode ?: storeVersionCodeFallback(),
                        isLoadingApp = false,
                    )
                }
            }
        }
    }

    fun onMessageChange(value: String) {
        _state.update { it.copy(message = value.take(MAX_MESSAGE_LENGTH), error = null) }
    }

    fun onImageSelected(uri: Uri?) {
        if (uri == null) return
        imageJob?.cancel()
        preparedBytes = null
        _state.update { it.copy(preview = null, isPreparingImage = true, error = null) }
        imageJob = viewModelScope.launch {
            try {
                val prepared = imagePreparer.prepare(uri)
                preparedBytes = prepared.bytes
                _state.update { it.copy(preview = prepared.preview, isPreparingImage = false) }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                _state.update {
                    it.copy(
                        preview = null,
                        isPreparingImage = false,
                        error = "Impossible de lire l’image : ${error.message ?: "format non pris en charge"}",
                    )
                }
            }
        }
    }

    fun removeImage() {
        imageJob?.cancel()
        preparedBytes = null
        _state.update { it.copy(preview = null, isPreparingImage = false, error = null) }
    }

    fun submit() {
        val current = _state.value
        if (current.isSubmitting) return
        if (current.isPreparingImage) {
            _state.update { it.copy(error = "L’image est encore en cours de préparation.") }
            return
        }
        val message = current.message.trim()
        if (message.isEmpty()) {
            _state.update { it.copy(error = "Décrivez ce qui se passe en quelques mots.") }
            return
        }
        val bytes = preparedBytes
        if (bytes == null) {
            _state.update { it.copy(error = "Joignez une image du problème.") }
            return
        }
        _state.update { it.copy(isSubmitting = true, error = null) }
        viewModelScope.launch {
            try {
                val serverUrl = current.serverUrl.ifBlank { settings.serverUrl.first() }
                val appVersion = current.appVersion ?: storeVersionFallback()
                val appVersionCode = current.appVersionCode ?: storeVersionCodeFallback()
                val device = BugReportDeviceInfo(
                    manufacturer = Build.MANUFACTURER,
                    model = Build.MODEL,
                    androidVersion = Build.VERSION.RELEASE,
                    sdkInt = Build.VERSION.SDK_INT,
                    storeVersion = BuildConfig.VERSION_NAME,
                    storeVersionCode = BuildConfig.VERSION_CODE,
                    locale = Locale.getDefault().toLanguageTag(),
                )
                val metaJson = BugReportMetaBuilder.buildJson(
                    message = message,
                    appSlug = slug,
                    appVersion = appVersion,
                    versionCode = appVersionCode,
                    device = device,
                )
                val submission = repository.submitBugReport(
                    baseUrl = serverUrl,
                    metaJson = metaJson,
                    imageBytes = bytes,
                )
                _state.update { it.copy(isSubmitting = false, result = submission) }
            } catch (error: Exception) {
                _state.update { it.copy(isSubmitting = false, error = friendlyMessage(error)) }
            }
        }
    }

    fun reset() {
        imageJob?.cancel()
        preparedBytes = null
        val current = _state.value
        _state.value = BugReportUiState(
            slug = slug,
            serverUrl = current.serverUrl,
            appName = current.appName,
            appVersion = current.appVersion,
            appVersionCode = current.appVersionCode,
            appIconUrl = current.appIconUrl,
            isLoadingApp = false,
        )
    }

    private fun storeVersionFallback(): String? =
        if (slug == "aoe-store") BuildConfig.VERSION_NAME else null

    private fun storeVersionCodeFallback(): Int? =
        if (slug == "aoe-store") BuildConfig.VERSION_CODE else null

    private fun friendlyMessage(error: Exception): String = when (error) {
        is ApiException -> when (error.statusCode) {
            413 -> "L’image ou le rapport est trop volumineux."
            429 -> error.message ?: "Trop de signalements envoyés. Réessayez plus tard."
            else -> error.message ?: "Erreur du serveur"
        }
        is IOException -> "Connexion au serveur impossible. Vérifiez l’URL et le réseau local."
        else -> error.message ?: "Erreur inconnue"
    }

    private companion object {
        const val MAX_MESSAGE_LENGTH = 4000
    }
}
