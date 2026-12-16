package dev.arglasses

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject

/**
 * Deepgram streaming transcription. A port of src/stt.mjs.
 *
 * Reconnects on its own, since Deepgram drops idle sockets. Callbacks are
 * delivered on [scope], which is the main thread.
 */
class SpeechToText(
    private val http: OkHttpClient,
    private val scope: CoroutineScope,
    private val apiKey: String,
    private val language: String,
    private val model: String = "nova-3",
    private val rate: Int = 16000,
    // Deepgram closes a segment only on a pause. Talk without pausing and
    // nothing is ever final, so past this long mid-utterance, ask it to.
    private val forceFinalMs: Long = 4000,
    private val listener: Listener,
) {
    interface Listener {
        fun onOpen()
        fun onClose(code: Int, reason: String)
        fun onError(message: String)
        fun onInterim(text: String, language: String?)
        fun onFinal(text: String, language: String?, forced: Boolean)
    }

    @Volatile private var ws: WebSocket? = null
    @Volatile private var open = false
    private var closing = false
    private var speakingSince = 0L
    private var retryDelay = RECONNECT_MIN_MS
    private var timers: Job? = null

    // OkHttp takes the https form of a WebSocket URL and upgrades it itself.
    private fun url() = "https://api.deepgram.com/v1/listen".toHttpUrl().newBuilder()
        .addQueryParameter("model", model)
        .addQueryParameter("encoding", "linear16")
        .addQueryParameter("sample_rate", rate.toString())
        .addQueryParameter("channels", "1")
        .addQueryParameter("interim_results", "true")
        .addQueryParameter("punctuate", "true")
        .addQueryParameter("smart_format", "true")
        .addQueryParameter("endpointing", "300")
        .addQueryParameter("utterance_end_ms", "1000")
        .apply { if (language.isNotEmpty()) addQueryParameter("language", language) }
        .build()

    fun connect() {
        if (closing) return
        val request = Request.Builder()
            .url(url())
            .header("Authorization", "Token $apiKey")
            .build()
        ws = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                scope.launch { opened(webSocket) }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                scope.launch { message(text) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                scope.launch { closed(code, reason) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                // A rejected key comes back as a failed upgrade, not a close.
                val code = response?.code ?: 0
                scope.launch {
                    if (code == 401 || code == 403) {
                        listener.onError("Deepgram отклонил ключ")
                        stopTimers()
                        open = false
                        ws = null
                    } else {
                        listener.onError("Deepgram: ${t.message ?: t.javaClass.simpleName}")
                        closed(code, t.message ?: "")
                    }
                }
            }
        })
    }

    private fun opened(socket: WebSocket) {
        open = true
        retryDelay = RECONNECT_MIN_MS
        timers = scope.launch {
            var sinceKeepalive = 0L
            while (isActive) {
                delay(FORCE_FINAL_CHECK_MS)
                sinceKeepalive += FORCE_FINAL_CHECK_MS
                if (sinceKeepalive >= KEEPALIVE_MS) {
                    sinceKeepalive = 0
                    socket.send("""{"type":"KeepAlive"}""")
                }
                maybeForceFinal(socket)
            }
        }
        listener.onOpen()
    }

    private fun message(raw: String) {
        val msg = runCatching { JSONObject(raw) }.getOrNull() ?: return
        if (msg.optString("type") != "Results") return
        val channel = msg.optJSONObject("channel") ?: return
        val alt = channel.optJSONArray("alternatives")?.optJSONObject(0) ?: return
        val text = alt.optString("transcript").trim()
        if (text.isEmpty()) return

        // In multilingual mode each alternative is tagged with what was heard.
        val language = alt.optJSONArray("languages")?.optString(0)?.takeIf { it.isNotEmpty() }
            ?: channel.optString("detected_language").takeIf { it.isNotEmpty() }

        if (msg.optBoolean("is_final")) {
            speakingSince = 0
            listener.onFinal(text, language, msg.optBoolean("from_finalize"))
        } else {
            if (speakingSince == 0L) speakingSince = System.currentTimeMillis()
            listener.onInterim(text, language)
        }
    }

    private fun closed(code: Int, reason: String) {
        stopTimers()
        open = false
        ws = null
        speakingSince = 0
        listener.onClose(code, reason)
        if (closing) return
        // 1008 is Deepgram's "bad credentials / bad params": retrying loops forever.
        if (code == 1008) {
            listener.onError("Deepgram отверг поток: $reason")
            return
        }
        val wait = retryDelay
        retryDelay = minOf(retryDelay * 2, RECONNECT_MAX_MS)
        scope.launch {
            delay(wait)
            connect()
        }
    }

    // Ask the server to close the current segment, so a long unbroken
    // sentence reaches the panel in pieces instead of all at the end.
    private fun maybeForceFinal(socket: WebSocket) {
        if (forceFinalMs <= 0 || speakingSince == 0L) return
        if (System.currentTimeMillis() - speakingSince < forceFinalMs) return
        socket.send("""{"type":"Finalize"}""")
        speakingSince = System.currentTimeMillis()
    }

    private fun stopTimers() {
        timers?.cancel()
        timers = null
    }

    /** Raw 16-bit PCM. Safe to call from the microphone thread. */
    fun send(pcm: ByteArray, length: Int) {
        if (open) ws?.send(pcm.toByteString(0, length))
    }

    fun close() {
        closing = true
        stopTimers()
        // Tells Deepgram to flush what it holds before hanging up.
        ws?.send("""{"type":"CloseStream"}""")
        ws?.close(1000, null)
        ws = null
        open = false
    }

    private companion object {
        const val KEEPALIVE_MS = 7000L
        const val FORCE_FINAL_CHECK_MS = 500L
        const val RECONNECT_MIN_MS = 500L
        const val RECONNECT_MAX_MS = 15000L
    }
}
