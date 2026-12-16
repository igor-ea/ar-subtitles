package dev.arglasses

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder

/**
 * The phone's microphone as 16 kHz mono 16-bit PCM, exactly what Deepgram is
 * told to expect, so nothing is resampled on the way.
 *
 * VOICE_RECOGNITION rather than MIC: it is the source Android tunes for
 * speech recognisers, without the call-style gain riding that clips speech.
 */
class Mic(private val onChunk: (ByteArray, Int) -> Unit) {
    @Volatile private var running = false
    private var thread: Thread? = null

    @SuppressLint("MissingPermission") // the activity asks before starting the service
    fun start() {
        if (running) return
        val minBuf = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuf, CHUNK_BYTES * 4),
        )
        running = true
        thread = Thread({
            val buf = ByteArray(CHUNK_BYTES)
            record.startRecording()
            try {
                while (running) {
                    val n = record.read(buf, 0, buf.size)
                    if (n > 0) onChunk(buf, n)
                }
            } finally {
                record.stop()
                record.release()
            }
        }, "mic").apply { start() }
    }

    fun stop() {
        running = false
        thread?.join(500)
        thread = null
    }

    companion object {
        const val RATE = 16000
        // 100 ms of audio: small enough for low latency, large enough that the
        // WebSocket is not flooded with frames.
        const val CHUNK_BYTES = RATE * 2 / 10
    }
}
