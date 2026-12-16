package dev.arglasses

import com.google.mlkit.common.model.DownloadConditions
import com.google.mlkit.nl.translate.TranslateLanguage
import com.google.mlkit.nl.translate.Translation
import com.google.mlkit.nl.translate.Translator
import com.google.mlkit.nl.translate.TranslatorOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.IOException

/**
 * Google Cloud Translation, the online one. Quick and cheap: the first
 * 500,000 characters a month are free, which is ten to fifteen hours of
 * speech. Needs an API key from a Google Cloud project with billing on.
 *
 * No context is sent between phrases, unlike Claude, so idiom that spans
 * two segments comes out literal.
 */
class GoogleCloudTranslator(
    private val http: OkHttpClient,
    private val apiKey: String,
    target: String,
) : PhraseTranslator {
    override val badge = "G"

    private val target = targetCode(target)
    private var chars = 0

    override fun summary(): String? = if (chars == 0) null else "Google: $chars символов"

    override suspend fun translate(text: String, language: String?): String? {
        if (language == target) return null

        val url = "https://translation.googleapis.com/language/translate/v2".toHttpUrl()
            .newBuilder().addQueryParameter("key", apiKey).build()
        // No source given: Google detects it, which copes with the language
        // switching mid-conversation better than trusting one tag.
        val body = FormBody.Builder()
            .add("q", text)
            .add("target", target)
            .add("format", "text")
            .build()
        val request = Request.Builder().url(url).post(body).build()

        val (code, raw) = withContext(Dispatchers.IO) {
            try {
                http.newCall(request).execute().use { it.code to (it.body?.string() ?: "") }
            } catch (e: IOException) {
                throw TranslateError("нет связи с Google: ${e.message}")
            }
        }
        if (code != 200) {
            val message = runCatching { JSONObject(raw).optJSONObject("error")?.optString("message") }
                .getOrNull() ?: raw.take(200)
            throw TranslateError(
                when (code) {
                    400 -> if ("API key" in message) "ключ Google не принят" else "Google: $message"
                    403 -> "Google: перевод не включён в проекте или нет оплаты — $message"
                    429 -> "Google ограничил частоту запросов"
                    else -> "Google $code: $message"
                },
            )
        }

        chars += text.length
        return JSONObject(raw).optJSONObject("data")
            ?.optJSONArray("translations")?.optJSONObject(0)
            ?.optString("translatedText")?.trim() ?: ""
    }
}

/**
 * Google's on-device translator. Free, needs no key, and keeps working with
 * no signal at all; each phrase takes tens of milliseconds. The price is
 * quality: these are the offline models, noticeably weaker than either
 * online service on casual speech.
 *
 * A model per language pair, about 30 MB each, downloaded once on first use.
 * Deepgram tags every phrase with what it heard, so the pair is picked per
 * phrase and Italian and English can alternate freely.
 */
class GoogleOfflineTranslator(
    target: String,
    // What to assume when recognition did not say: the language this was
    // built to follow.
    private val defaultSource: String = TranslateLanguage.ITALIAN,
    private val onStatus: (String) -> Unit = {},
) : PhraseTranslator {
    override val badge = "G·"

    private val target = TranslateLanguage.fromLanguageTag(targetCode(target)) ?: TranslateLanguage.RUSSIAN
    private val clients = mutableMapOf<String, Translator>()
    private val ready = mutableSetOf<String>()

    /** Fetch the usual pairs ahead of time, so the first phrase is not a wait. */
    suspend fun prepare(sources: List<String> = listOf(TranslateLanguage.ITALIAN, TranslateLanguage.ENGLISH)) {
        for (source in sources) runCatching { client(source) }
    }

    override suspend fun translate(text: String, language: String?): String? {
        val source = language?.let { TranslateLanguage.fromLanguageTag(it.substringBefore('-')) } ?: defaultSource
        if (source == target) return null
        return try {
            client(source).translate(text).await().trim()
        } catch (e: Exception) {
            throw TranslateError("офлайн-перевод: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    private suspend fun client(source: String): Translator {
        val client = clients.getOrPut(source) {
            Translation.getClient(
                TranslatorOptions.Builder().setSourceLanguage(source).setTargetLanguage(target).build(),
            )
        }
        if (source !in ready) {
            onStatus("скачиваю модель $source → $target…")
            try {
                client.downloadModelIfNeeded(DownloadConditions.Builder().build()).await()
            } catch (e: Exception) {
                throw TranslateError("не скачалась модель $source → $target: ${e.message}")
            }
            ready += source
            onStatus("модель $source → $target готова")
        }
        return client
    }

    override fun close() {
        clients.values.forEach { it.close() }
        clients.clear()
    }
}
