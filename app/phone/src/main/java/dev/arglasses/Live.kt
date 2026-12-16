package dev.arglasses

import kotlinx.coroutines.flow.MutableStateFlow

/** What the glasses are doing. Modes displace one another, never stack. */
enum class Mode(val title: String, val badge: String) {
    IDLE("Ожидание", "AR"),
    TRANSLATE("Перевод", "пер"),
    TRANSCRIBE("Субтитры", "суб"),
    TELEPROMPT("Суфлёр", "суф"),
}

/**
 * The service's state, for the screen to watch. The service writes, the
 * activity only reads; both run on the main thread.
 */
object Live {
    val glasses = MutableStateFlow(GlassesLink.State.OFF)
    val mode = MutableStateFlow(Mode.IDLE)
    val listening = MutableStateFlow(false)
    val board = MutableStateFlow("")
    val error = MutableStateFlow("")
    val feed = MutableStateFlow<List<String>>(emptyList())

    fun log(line: String) {
        feed.value = (feed.value + line).takeLast(40)
    }
}
