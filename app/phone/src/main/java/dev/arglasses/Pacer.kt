package dev.arglasses

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.max
import kotlin.math.min

/**
 * Meters text onto the panel at a readable rate. A port of src/pacer.mjs.
 *
 * Recognition settles whole sentences at once and translation adds its own
 * lumps, so sent straight through a paragraph lands in one frame and scrolls
 * past unread. Text is queued and released a line at a time instead, each
 * line dwelling as long as it takes to read, with the rate rising gently as
 * the backlog grows.
 *
 * Runs on the caller's scope, which is the main thread: every method is
 * called from there and nothing here is locked.
 */
class Pacer(
    private val scope: CoroutineScope,
    var cols: Int = 14,
    var cps: Int = 16,
    // A floor per line, not the pace itself. The host's 900 ms suited a
    // 25-column panel; at 14 columns it capped output near 15 characters a
    // second, below the pace of translated speech, and the queue grew
    // without end. Low enough now that cps decides.
    private val minLineMs: Long = 300,
    private val lagChars: Int = 120,
    private val maxCatchUp: Double = 2.0,
    // How far behind the speaker the panel may fall before the oldest words
    // are dropped. Measured in time rather than characters, because time is
    // what the reader feels: thirty seconds behind a conversation is useless,
    // however legible.
    var maxLagMs: Long = 6000,
    private val onLine: (String) -> Unit,
    private val onDropped: (Int) -> Unit = {},
) {
    private val pending = ArrayDeque<String>()
    private var job: Job? = null

    val backlog: Int get() = pending.sumOf { it.glyphs() + 1 }
    val idle: Boolean get() = pending.isEmpty() && job == null

    /** Queue text. The first chunk after a quiet spell goes out at once. */
    fun push(text: String) {
        val words = text.split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return
        pending.addAll(words)

        // A queue this far behind will never be caught up at a readable pace,
        // and its oldest words are stale anyway. The limit is what the pacer
        // can release in maxLagMs at its fastest.
        if (maxLagMs > 0) {
            val limit = (cps * maxCatchUp * maxLagMs / 1000).toInt()
            var dropped = 0
            while (backlog > limit && pending.size > 1) {
                dropped += pending.removeFirst().glyphs() + 1
            }
            if (dropped > 0) onDropped(dropped)
        }

        if (job == null) job = scope.launch { run() }
    }

    fun clear() {
        pending.clear()
        job?.cancel()
        job = null
    }

    private suspend fun run() {
        while (pending.isNotEmpty()) {
            val chunk = takeChunk()
            onLine(chunk)
            val rate = cps * catchUp()
            delay(max(minLineMs, (chunk.glyphs() / rate * 1000).toLong()))
        }
        job = null
    }

    // A backlog of lagChars doubles the rate, rising to the ceiling.
    private fun catchUp() = min(maxCatchUp, 1.0 + backlog.toDouble() / lagChars)

    /** Whole words up to one line's worth. */
    private fun takeChunk(): String {
        var chunk = ""
        while (pending.isNotEmpty()) {
            val word = pending.first()
            val candidate = if (chunk.isEmpty()) word else "$chunk $word"
            if (chunk.isNotEmpty() && candidate.glyphs() > cols) break
            chunk = candidate
            pending.removeFirst()
            // A word longer than the panel goes alone; the firmware hard-wraps it.
            if (chunk.glyphs() >= cols) break
        }
        return chunk
    }
}

/** Length in characters as the panel counts them, not UTF-16 units. */
fun String.glyphs(): Int = codePointCount(0, length)
