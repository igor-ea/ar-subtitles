package dev.arglasses

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * The whole pipeline, kept alive in a foreground service so it carries on
 * with the phone in a pocket: microphone → Deepgram → Claude → pacer →
 * glasses. The phone-side twin of src/main.mjs.
 *
 * The activity drives it with intents and watches [Live] for the result.
 */
class GlassesService : Service() {
    private val scope = MainScope()
    private val http = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()

    private lateinit var settings: Settings
    private lateinit var link: GlassesLink
    private lateinit var pacer: Pacer

    private var stt: SpeechToText? = null
    private var mic: Mic? = null
    private var translator: PhraseTranslator? = null
    private var finalsJob: Job? = null
    private var hudJob: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false

    override fun onCreate() {
        super.onCreate()
        settings = Settings(this)
        link = GlassesLink(this, scope, settings, linkListener)
        pacer = Pacer(
            scope,
            onLine = { link.final(it) },
            onDropped = { Live.log("пропущено $it символов — слишком отстали") },
        )
        hudJob = scope.launch {
            while (isActive) {
                pushHud()
                delay(20_000)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground()
        when (intent?.action) {
            ACTION_CONNECT -> link.start()
            ACTION_MODE -> setMode(Mode.valueOf(intent.getStringExtra(EXTRA_MODE) ?: Mode.IDLE.name))
            ACTION_TELEPROMPT -> teleprompt(intent.getStringExtra(EXTRA_TEXT) ?: "")
            ACTION_PANEL -> applyPanel(intent)
            ACTION_STOP -> shutdown()
        }
        return START_NOT_STICKY
    }

    // --- Glasses -------------------------------------------------------------

    private val linkListener = object : GlassesLink.Listener {
        override fun onState(state: GlassesLink.State) {
            Live.glasses.value = state
            if (state == GlassesLink.State.READY) {
                // The board keeps nothing across a reconnect worth trusting:
                // send the panel settings and the idle screen every time.
                link.font(settings.font)
                link.contrast(settings.contrast)
                link.scrollSpeed(settings.scrollSpeed)
                link.status()
                pushHud()
            }
            updateNotification()
        }

        override fun onLine(line: String) {
            if (line.startsWith("ok ")) {
                Live.board.value = line
                pacer.cols = link.cols
            }
        }
    }

    private fun applyPanel(intent: Intent) {
        if (intent.hasExtra(EXTRA_FONT)) {
            settings.font = intent.getIntExtra(EXTRA_FONT, 1)
            link.font(settings.font)
            link.status() // the new font changes the line width
        }
        if (intent.hasExtra(EXTRA_CONTRAST)) {
            settings.contrast = intent.getIntExtra(EXTRA_CONTRAST, 255)
            link.contrast(settings.contrast)
        }
        if (intent.hasExtra(EXTRA_SCROLL)) {
            settings.scrollSpeed = intent.getIntExtra(EXTRA_SCROLL, 24)
            link.scrollSpeed(settings.scrollSpeed)
        }
        if (intent.hasExtra(EXTRA_CPS)) {
            settings.cps = intent.getIntExtra(EXTRA_CPS, 16)
            pacer.cps = settings.cps // takes effect on the very next line
        }
        if (intent.hasExtra(EXTRA_LAG)) {
            settings.maxLagSec = intent.getIntExtra(EXTRA_LAG, 6)
            pacer.maxLagMs = settings.maxLagSec * 1000L
        }
        intent.getStringExtra(EXTRA_ROTATE)?.let { link.rotate(it) }
        if (intent.hasExtra(EXTRA_WAVE)) link.wave(intent.getBooleanExtra(EXTRA_WAVE, false))
        intent.getStringExtra(EXTRA_TEXT)?.let { link.final(it) }
    }

    private fun pushHud() {
        val clock = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())
        link.hud(clock, Live.mode.value.badge, if (Live.listening.value) 3 else 0)
    }

    // --- Modes ---------------------------------------------------------------

    private fun setMode(mode: Mode) {
        stopListening()
        pacer.clear()
        link.clear()
        Live.error.value = ""
        Live.mode.value = mode
        when (mode) {
            Mode.TRANSLATE -> startListening(translate = true)
            Mode.TRANSCRIBE -> startListening(translate = false)
            Mode.TELEPROMPT, Mode.IDLE -> Unit
        }
        pushHud()
        updateNotification()
    }

    private fun teleprompt(text: String) {
        setMode(Mode.TELEPROMPT)
        settings.teleprompt = text
        pacer.cps = settings.cps
        // A script is read at its own pace; nothing in it goes stale.
        pacer.maxLagMs = 0
        pacer.push(text)
        Live.log("суфлёр: ${text.glyphs()} символов")
    }

    private fun startListening(translate: Boolean) {
        val dgKey = settings.deepgramKey
        if (dgKey.isEmpty()) {
            Live.error.value = "Нет ключа Deepgram — впиши его в настройках"
            Live.mode.value = Mode.IDLE
            return
        }
        translator = if (translate) createTranslator() else null
        pacer.cps = settings.cps
        pacer.maxLagMs = settings.maxLagSec * 1000L

        // Phrases are translated strictly in order. Two can arrive closer
        // together than a translation takes, and out of order reads as nonsense.
        val finals = Channel<Pair<String, String?>>(Channel.UNLIMITED)
        finalsJob = scope.launch {
            for ((text, language) in finals) handleFinal(text, language)
        }

        val recognizer = SpeechToText(
            http, scope, dgKey, settings.language,
            forceFinalMs = settings.forceFinalMs.toLong(),
            listener = object : SpeechToText.Listener {
                override fun onOpen() {
                    Live.listening.value = true
                    pushHud()
                }

                override fun onClose(code: Int, reason: String) {
                    Live.listening.value = false
                    pushHud()
                }

                override fun onError(message: String) {
                    Live.error.value = message
                }

                override fun onInterim(text: String, language: String?) = Unit

                override fun onFinal(text: String, language: String?, forced: Boolean) {
                    finals.trySend(text to language)
                }
            },
        )
        stt = recognizer
        recognizer.connect()
        mic = Mic { buf, n -> recognizer.send(buf, n) }.also { it.start() }

        // Recording keeps the CPU up on most phones, but not all of them
        // promise it with the screen off.
        wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "arglasses:listen")
            .apply { acquire(4 * 60 * 60 * 1000L) }
    }

    // The one the user picked, or nothing if it cannot run, in which case the
    // speech goes to the panel as spoken.
    private fun createTranslator(): PhraseTranslator? = when (settings.translator) {
        "google" -> if (settings.googleKey.isEmpty()) {
            Live.error.value = "Нет ключа Google — показываю без перевода"
            null
        } else {
            GoogleCloudTranslator(http, settings.googleKey, settings.target)
        }
        "offline" -> GoogleOfflineTranslator(settings.target, onStatus = { Live.log(it) }).also {
            scope.launch { it.prepare() }
        }
        else -> if (settings.anthropicKey.isEmpty()) {
            Live.error.value = "Нет ключа Anthropic — показываю без перевода"
            null
        } else {
            ClaudeTranslator(http, settings.anthropicKey, settings.model, settings.target)
        }
    }

    private suspend fun handleFinal(text: String, language: String?) {
        Live.log("› $text")
        val t = translator
        if (t == null) {
            pacer.push(text)
            return
        }
        try {
            // Null: already in the target language, show it as spoken.
            val out = t.translate(text, language) ?: text
            if (out.isNotEmpty()) {
                pacer.push(out)
                Live.log("‹ $out")
            }
        } catch (e: TranslateError) {
            Live.error.value = e.message ?: "ошибка перевода"
            // Better a line of Italian on the panel than a gap.
            pacer.push(text)
        }
    }

    private fun stopListening() {
        mic?.stop()
        mic = null
        stt?.close()
        stt = null
        finalsJob?.cancel()
        finalsJob = null
        translator?.summary()?.let { Live.log(it) }
        translator?.close()
        translator = null
        wakeLock?.takeIf { it.isHeld }?.release()
        wakeLock = null
        Live.listening.value = false
    }

    private fun shutdown() {
        stopListening()
        pacer.clear()
        Live.mode.value = Mode.IDLE
        link.clear()
        scope.launch {
            delay(300) // let the clear reach the panel
            link.stop()
            stopForeground(STOP_FOREGROUND_REMOVE)
            foreground = false
            stopSelf()
        }
    }

    override fun onDestroy() {
        stopListening()
        link.stop()
        hudJob?.cancel()
        scope.cancel()
        super.onDestroy()
    }

    // --- Notification --------------------------------------------------------

    private fun goForeground() {
        if (foreground) return
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Очки", NotificationManager.IMPORTANCE_LOW),
        )
        val n = buildNotification()
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(
                NOTIFICATION_ID, n,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
            )
        } else {
            startForeground(NOTIFICATION_ID, n)
        }
        foreground = true
    }

    private fun updateNotification() {
        if (!foreground) return
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification())
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, GlassesService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val glasses = when (Live.glasses.value) {
            GlassesLink.State.READY -> "очки подключены"
            GlassesLink.State.OFF -> "очки отключены"
            else -> "ищу очки…"
        }
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(Live.mode.value.title)
            .setContentText(glasses)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Стоп", stop).build())
            .build()
    }

    companion object {
        const val ACTION_CONNECT = "connect"
        const val ACTION_MODE = "mode"
        const val ACTION_TELEPROMPT = "teleprompt"
        const val ACTION_PANEL = "panel"
        const val ACTION_STOP = "stop"
        const val EXTRA_MODE = "mode"
        const val EXTRA_TEXT = "text"
        const val EXTRA_FONT = "font"
        const val EXTRA_CONTRAST = "contrast"
        const val EXTRA_ROTATE = "rotate"
        const val EXTRA_WAVE = "wave"
        const val EXTRA_SCROLL = "scroll"
        const val EXTRA_CPS = "cps"
        const val EXTRA_LAG = "lag"
        private const val CHANNEL = "glasses"
        private const val NOTIFICATION_ID = 1

        fun send(context: Context, action: String, fill: Intent.() -> Unit = {}) {
            val intent = Intent(context, GlassesService::class.java).setAction(action).apply(fill)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        }
    }
}
