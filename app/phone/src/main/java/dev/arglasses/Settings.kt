package dev.arglasses

import android.content.Context

/**
 * Everything the user can change, kept in SharedPreferences.
 *
 * Mirrors the host's .env. The two keys fall back to whatever .env held at
 * build time, so a fresh install works without typing a key on a phone.
 */
class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    private fun str(key: String, default: String) = prefs.getString(key, null) ?: default
    private fun put(key: String, value: String) = prefs.edit().putString(key, value).apply()
    private fun int(key: String, default: Int) = prefs.getInt(key, default)
    private fun put(key: String, value: Int) = prefs.edit().putInt(key, value).apply()

    var deepgramKey: String
        get() = str("deepgram_key", BuildConfig.DEEPGRAM_KEY)
        set(v) = put("deepgram_key", v.trim())

    var anthropicKey: String
        get() = str("anthropic_key", BuildConfig.ANTHROPIC_KEY)
        set(v) = put("anthropic_key", v.trim())

    var googleKey: String
        get() = str("google_key", BuildConfig.GOOGLE_KEY)
        set(v) = put("google_key", v.trim())

    /** Which translator: "claude", "google" (online) or "offline" (on the phone). */
    var translator: String
        get() = str("translator", "offline")
        set(v) = put("translator", v)

    /** Deepgram language: "multi" hears Italian and English in one stream. */
    var language: String
        get() = str("language", "multi")
        set(v) = put("language", v.trim())

    var target: String
        get() = str("target", "русский")
        set(v) = put("target", v.trim())

    var model: String
        get() = str("model", "claude-haiku-4-5")
        set(v) = put("model", v.trim())

    /** Panel font index, 0..4 as in the firmware's table. */
    var font: Int
        get() = int("font", 1)
        set(v) = put("font", v)

    var contrast: Int
        get() = int("contrast", 255)
        set(v) = put("contrast", v)

    /** How fast text creeps up the panel, pixels per second. */
    var scrollSpeed: Int
        get() = int("scroll_speed", 24)
        set(v) = put("scroll_speed", v)

    /** Characters per second released to the panel; subtitle guidance is 15-20. */
    var cps: Int
        get() = int("cps", 16)
        set(v) = put("cps", v)

    /** Most the panel may lag the speaker before old words are dropped, seconds. */
    var maxLagSec: Int
        get() = int("max_lag_sec", 6)
        set(v) = put("max_lag_sec", v)

    /** How long to wait mid-utterance before asking Deepgram to close a segment. */
    var forceFinalMs: Int
        get() = int("force_final_ms", 4000)
        set(v) = put("force_final_ms", v)

    /** The glasses found last time, so reconnecting skips the scan. */
    var glassesAddress: String
        get() = str("glasses_address", "")
        set(v) = put("glasses_address", v)

    var teleprompt: String
        get() = str("teleprompt", "")
        set(v) = put("teleprompt", v)
}
