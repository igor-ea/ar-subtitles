package dev.arglasses

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/**
 * One phrase in, one phrase out. Three of these exist because each trades
 * something different: Claude reads idiom best, Google online is cheap and
 * quick, Google offline needs neither a key nor a network.
 */
interface PhraseTranslator {
    /** Short name for the panel's idle screen and the log. */
    val badge: String

    /** Null means "show it as spoken": the text needed no translating. */
    suspend fun translate(text: String, language: String?): String?

    /** One line for the log when the session ends, or null. */
    fun summary(): String? = null

    fun close() = Unit
}

class TranslateError(message: String) : Exception(message)

/** Target names the user types, to the language codes the services want. */
fun targetCode(target: String): String = when (target.trim().lowercase()) {
    "русский", "russian", "ru" -> "ru"
    "английский", "english", "en" -> "en"
    "итальянский", "italiano", "italian", "it" -> "it"
    else -> target.trim().lowercase()
}

/**
 * Translation through the Anthropic API. A port of src/translate.mjs.
 *
 * The phone cannot run the Claude Code CLI or Ollama, so this is the Claude
 * backend that travels. With no credit on the account the caller shows the
 * recognised speech untranslated, which keeps the glasses useful as a live
 * transcriber.
 */
class ClaudeTranslator(
    private val http: OkHttpClient,
    private val apiKey: String,
    private val model: String,
    target: String,
) : PhraseTranslator {
    override val badge = "AI"

    private var calls = 0
    private var inputTokens = 0
    private var outputTokens = 0

    // Haiku 4.5 list pricing, USD per million tokens.
    override fun summary(): String? =
        if (calls == 0) null else "Claude: $calls фраз, ~$%.4f".format((inputTokens * 1.0 + outputTokens * 5.0) / 1e6)

    private val system = """Ты — синхронный переводчик субтитров. Переводишь живую речь на $target.

Правила:
- Выводи ТОЛЬКО перевод. Никаких кавычек, пояснений, исходного текста или пометок.
- Сохраняй имена, числа, названия и единицы измерения.
- Разговорный регистр, короткие фразы: текст идёт субтитрами на крошечный экран.
- Текст приходит из распознавания речи — он может быть без заглавных букв, с ошибками или обрывочным. Переводи то, что явно имелось в виду, и ничего не додумывай.
- Если фраза оборвана на середине, так же оборванной её и переведи.
- Если переводить нечего (шум, одно слово-заполнитель), верни пустую строку."""

    // Already in the target language: nothing to pay for.
    private val targetCode = targetCode(target)

    private val history = ArrayDeque<Pair<String, String>>()

    override suspend fun translate(text: String, language: String?): String? {
        if (language == targetCode) return null

        val prompt = buildString {
            if (history.isNotEmpty()) {
                append("Предыдущие реплики (контекст, переводить не надо):\n")
                history.forEach { (src, dst) -> append("$src → $dst\n") }
                append("\n")
            }
            append("Переведи:\n$text")
        }

        val body = JSONObject()
            .put("model", model)
            .put("max_tokens", MAX_TOKENS)
            .put("system", system)
            .put("messages", JSONArray().put(JSONObject().put("role", "user").put("content", prompt)))
            .toString()

        val request = Request.Builder()
            .url("https://api.anthropic.com/v1/messages")
            .header("x-api-key", apiKey)
            .header("anthropic-version", "2023-06-01")
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()

        val (code, raw) = withContext(Dispatchers.IO) {
            try {
                http.newCall(request).execute().use { it.code to (it.body?.string() ?: "") }
            } catch (e: IOException) {
                throw TranslateError("нет связи с Anthropic: ${e.message}")
            }
        }
        if (code != 200) throw describe(code, raw)

        val msg = JSONObject(raw)
        msg.optJSONObject("usage")?.let {
            calls++
            inputTokens += it.optInt("input_tokens")
            outputTokens += it.optInt("output_tokens")
        }
        if (msg.optString("stop_reason") == "refusal") throw TranslateError("модель отказалась переводить")

        val content = msg.optJSONArray("content") ?: JSONArray()
        val out = clean(buildString {
            for (i in 0 until content.length()) {
                val block = content.optJSONObject(i) ?: continue
                if (block.optString("type") == "text") append(block.optString("text"))
            }
        })

        if (out.isNotEmpty()) {
            history.addLast(text to out)
            if (history.size > CONTEXT_PAIRS) history.removeFirst()
        }
        return out
    }

    // The model is told to return bare text, but a stray wrapping quote would
    // look broken on a 14-column panel.
    private fun clean(text: String): String {
        var s = text.trim()
        if (s.length > 1 && s.first() in "\"«“" && s.last() in "\"»”") s = s.substring(1, s.length - 1).trim()
        return s
    }

    // Most specific first, so a 404 on a mistyped model does not read as an outage.
    private fun describe(code: Int, raw: String): TranslateError {
        val message = runCatching { JSONObject(raw).optJSONObject("error")?.optString("message") }
            .getOrNull() ?: raw.take(200)
        return TranslateError(
            when {
                code == 401 -> "ключ Anthropic не принят"
                code == 404 -> "модель не найдена: $model"
                code == 429 -> "Anthropic ограничил частоту запросов"
                "credit balance" in message -> "на счёте Anthropic нет денег — пополни в Plans & Billing"
                "anthropic-workspace-id" in message -> "ключ уровня организации: нужен ключ рабочего пространства"
                else -> "Anthropic $code: $message"
            },
        )
    }

    private companion object {
        const val CONTEXT_PAIRS = 3
        const val MAX_TOKENS = 512 // one phrase; a cap keeps latency down
    }
}
