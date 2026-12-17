package dev.proxboss.aoestore.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class BugReportImagePreparer(context: Context) {

    private val resolver = context.applicationContext.contentResolver

    data class PreparedImage(
        val bytes: ByteArray,
        val preview: Bitmap,
        val mimeType: String = "image/jpeg",
        val fileName: String = "capture.jpg",
    )

    suspend fun prepare(uri: Uri): PreparedImage = withContext(Dispatchers.IO) {
        try {
            val bitmap = decode(uri)
            var bytes = compress(bitmap, 88)
            if (bytes.size > MAX_IMAGE_BYTES) bytes = compress(bitmap, 70)
            if (bytes.size > MAX_IMAGE_BYTES) {
                bitmap.recycle()
                throw IOException("Image trop volumineuse (maximum 10 Mo)")
            }
            val preview = makePreview(bitmap)
            PreparedImage(bytes = bytes, preview = preview)
        } catch (error: ImageDecoder.DecodeException) {
            throw IOException("Format d’image non pris en charge", error)
        }
    }

    private fun decode(uri: Uri): Bitmap {
        val source = ImageDecoder.createSource(resolver, uri)
        return ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            val width = info.size.width
            val height = info.size.height
            if (width > MAX_SOURCE_DIMENSION || height > MAX_SOURCE_DIMENSION) {
                val scale = MAX_SOURCE_DIMENSION.toFloat() / maxOf(width, height)
                decoder.setTargetSize(
                    (width * scale).roundToInt().coerceAtLeast(1),
                    (height * scale).roundToInt().coerceAtLeast(1),
                )
            }
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
    }

    private fun compress(bitmap: Bitmap, quality: Int): ByteArray {
        val output = ByteArrayOutputStream()
        if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)) {
            throw IOException("Compression de l’image impossible")
        }
        val bytes = output.toByteArray()
        if (bytes.isEmpty()) throw IOException("Image vide")
        return bytes
    }

    private fun makePreview(bitmap: Bitmap): Bitmap {
        if (bitmap.width <= PREVIEW_DIMENSION && bitmap.height <= PREVIEW_DIMENSION) return bitmap
        val scale = PREVIEW_DIMENSION.toFloat() / maxOf(bitmap.width, bitmap.height)
        val scaled = Bitmap.createScaledBitmap(
            bitmap,
            (bitmap.width * scale).roundToInt().coerceAtLeast(1),
            (bitmap.height * scale).roundToInt().coerceAtLeast(1),
            true,
        )
        bitmap.recycle()
        return scaled
    }

    private companion object {
        const val MAX_SOURCE_DIMENSION = 1600
        const val PREVIEW_DIMENSION = 900
        const val MAX_IMAGE_BYTES = 10 * 1024 * 1024
    }
}
