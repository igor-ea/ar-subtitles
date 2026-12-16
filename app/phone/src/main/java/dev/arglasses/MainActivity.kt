package dev.arglasses

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * One activity, a home screen and three sub-screens swapped in place.
 *
 * Laid out the way glasses companion apps usually are: the glasses and their
 * state at the top, the modes below as tiles, and what is being said
 * underneath. The screen only sends intents to [GlassesService] and watches
 * [Live]; nothing here touches Bluetooth or the network.
 */
class MainActivity : Activity() {
    private val scope = MainScope()
    private var watch: Job? = null
    private lateinit var settings: Settings
    private var onPermitted: (() -> Unit)? = null
    private var screen = "home"

    private val bg by lazy { getColor(R.color.bg) }
    private val card by lazy { getColor(R.color.card) }
    private val cardHi by lazy { getColor(R.color.card_hi) }
    private val ink by lazy { getColor(R.color.text) }
    private val muted by lazy { getColor(R.color.muted) }
    private val accent by lazy { getColor(R.color.accent) }
    private val warn by lazy { getColor(R.color.warn) }
    private val bad by lazy { getColor(R.color.bad) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings(this)
        showHome()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    @Deprecated("Activity back handling; fine for a single-activity app")
    override fun onBackPressed() {
        if (screen != "home") showHome() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    // --- Screens -------------------------------------------------------------

    private fun showHome() {
        screen = "home"
        val page = page()
        page.addView(title("AR Очки"))

        // Glasses card: what they are, whether they are there, one button.
        val glassesCard = cardView()
        val status = label("", 15f, ink)
        val detail = label("", 13f, muted)
        val connect = button("Подключить") {
            withPermissions { GlassesService.send(this, GlassesService.ACTION_CONNECT) }
        }
        glassesCard.addView(label("AR-Glasses", 20f, ink, bold = true))
        glassesCard.addView(status)
        glassesCard.addView(detail)
        glassesCard.addView(connect)
        page.addView(glassesCard)

        // Modes, two to a row.
        val tiles = mutableMapOf<Mode, TextView>()
        fun modeTile(mode: Mode, hint: String) = tile(mode.title, hint) {
            val next = if (Live.mode.value == mode) Mode.IDLE else mode
            withPermissions {
                GlassesService.send(this, GlassesService.ACTION_MODE) {
                    putExtra(GlassesService.EXTRA_MODE, next.name)
                }
            }
        }.also { tiles[mode] = it }

        page.addView(row(modeTile(Mode.TRANSLATE, "речь → ${settings.target}"), modeTile(Mode.TRANSCRIBE, "речь как есть")))
        page.addView(
            row(
                tile("Суфлёр", "свой текст") { showTeleprompt() }.also { tiles[Mode.TELEPROMPT] = it },
                tile("Экран очков", "шрифт, яркость") { showPanel() },
            ),
        )
        page.addView(row(tile("Настройки", "ключи, языки") { showSettings() }, View(this)))

        val error = label("", 13f, warn)
        page.addView(error)

        page.addView(section("Сейчас"))
        val feed = label("", 14f, ink).apply { typeface = Typeface.MONOSPACE }
        page.addView(cardView().apply { addView(feed) })

        watch?.cancel()
        watch = scope.launch {
            combine(Live.glasses, Live.mode, Live.listening, Live.board) { g, m, l, b -> listOf(g, m, l, b) }
                .collect {
                    val g = Live.glasses.value
                    status.text = when (g) {
                        GlassesLink.State.READY -> "● подключены"
                        GlassesLink.State.SCANNING -> "○ ищу очки…"
                        GlassesLink.State.CONNECTING -> "○ подключаюсь…"
                        GlassesLink.State.OFF -> "○ не подключены"
                    }
                    status.setTextColor(if (g == GlassesLink.State.READY) accent else muted)
                    detail.text = buildString {
                        append("режим: ${Live.mode.value.title}")
                        if (Live.listening.value) append(" · слушаю")
                        boardSummary(Live.board.value)?.let { append(" · $it") }
                    }
                    connect.visibility = if (g == GlassesLink.State.OFF) View.VISIBLE else View.GONE
                    tiles.forEach { (mode, tile) ->
                        tile.background = rounded(if (Live.mode.value == mode) cardHi else card, mode == Live.mode.value)
                    }
                }
        }
        scope.launch { Live.error.collect { error.text = it; error.visibility = if (it.isEmpty()) View.GONE else View.VISIBLE } }
        scope.launch { Live.feed.collect { feed.text = it.takeLast(12).joinToString("\n").ifEmpty { "тишина" } } }
    }

    private fun showTeleprompt() {
        screen = "teleprompt"
        watch?.cancel()
        val page = page()
        page.addView(title("Суфлёр"))
        page.addView(label("Текст побежит по очкам в темпе чтения.", 14f, muted))
        val input = edit(settings.teleprompt, multiline = true)
        page.addView(input)
        val speed = label("Скорость: ${settings.cps} символов в секунду", 14f, ink)
        page.addView(speed)
        page.addView(slider(8, 30, settings.cps) { v ->
            settings.cps = v
            speed.text = "Скорость: $v символов в секунду"
        })
        page.addView(button("Показать на очках") {
            withPermissions {
                GlassesService.send(this, GlassesService.ACTION_TELEPROMPT) {
                    putExtra(GlassesService.EXTRA_TEXT, input.text.toString())
                }
                showHome()
            }
        })
    }

    private fun showPanel() {
        screen = "panel"
        watch?.cancel()
        val page = page()
        page.addView(title("Экран очков"))

        fun panel(fill: android.content.Intent.() -> Unit) =
            GlassesService.send(this, GlassesService.ACTION_PANEL, fill)

        page.addView(section("Шрифт"))
        page.addView(
            row(*arrayOf("4×6", "5×8", "6×12", "6×13", "7×13").mapIndexed { i, name ->
                small(name) { panel { putExtra(GlassesService.EXTRA_FONT, i) } }
            }.toTypedArray()),
        )

        page.addView(section("Яркость"))
        page.addView(slider(10, 255, settings.contrast) { v ->
            panel { putExtra(GlassesService.EXTRA_CONTRAST, v) }
        })

        page.addView(section("Скорость прокрутки"))
        val scrollLabel = label("${settings.scrollSpeed} пикселей в секунду", 14f, ink)
        page.addView(scrollLabel)
        page.addView(slider(4, 80, settings.scrollSpeed) { v ->
            scrollLabel.text = "$v пикселей в секунду"
            panel { putExtra(GlassesService.EXTRA_SCROLL, v) }
        })

        page.addView(section("Темп текста"))
        val cpsLabel = label("${settings.cps} символов в секунду", 14f, ink)
        page.addView(cpsLabel)
        page.addView(slider(6, 40, settings.cps) { v ->
            cpsLabel.text = "$v символов в секунду"
            panel { putExtra(GlassesService.EXTRA_CPS, v) }
        })

        page.addView(section("Максимальное отставание"))
        val lagLabel = label("${settings.maxLagSec} с — старое выбрасывается, чтобы догнать речь", 14f, ink)
        page.addView(lagLabel)
        page.addView(slider(2, 30, settings.maxLagSec) { v ->
            lagLabel.text = "$v с — старое выбрасывается, чтобы догнать речь"
            panel { putExtra(GlassesService.EXTRA_LAG, v) }
        })

        page.addView(section("Ориентация"))
        page.addView(
            row(
                small("обычно") { panel { putExtra(GlassesService.EXTRA_ROTATE, "0") } },
                small("180°") { panel { putExtra(GlassesService.EXTRA_ROTATE, "2") } },
                small("зеркало ↔") { panel { putExtra(GlassesService.EXTRA_ROTATE, "h") } },
                small("зеркало ↕") { panel { putExtra(GlassesService.EXTRA_ROTATE, "v") } },
            ),
        )

        page.addView(section("Ожидание"))
        page.addView(
            row(
                small("часы") { panel { putExtra(GlassesService.EXTRA_WAVE, false) } },
                small("волна") { panel { putExtra(GlassesService.EXTRA_WAVE, true) } },
            ),
        )

        page.addView(section("Проверка"))
        page.addView(button("Привет на очки") {
            panel { putExtra(GlassesService.EXTRA_TEXT, "Привет! Это телефон") }
        })
    }

    private fun showSettings() {
        screen = "settings"
        watch?.cancel()
        val page = page()
        page.addView(title("Настройки"))

        page.addView(section("Переводчик"))
        var choice = settings.translator
        val choices = listOf("claude" to "Claude", "google" to "Google", "offline" to "Google офлайн")
        val choiceButtons = mutableListOf<Button>()
        fun paintChoices() = choiceButtons.forEachIndexed { i, b ->
            b.background = rounded(if (choices[i].first == choice) cardHi else card, choices[i].first == choice)
        }
        page.addView(row(*choices.map { (id, name) ->
            small(name) {
                choice = id
                paintChoices()
            }.also { choiceButtons += it }
        }.toTypedArray()))
        paintChoices()
        page.addView(label("Claude — лучше всех понимает разговорную речь, нужны кредиты API (подписка Pro их не даёт). " +
            "Google — быстро и дёшево, нужен ключ Cloud Translation. " +
            "Google офлайн — бесплатно и без интернета, но проще по качеству.", 12f, muted))

        page.addView(section("Ключ Deepgram (распознавание)"))
        val dg = edit(settings.deepgramKey, secret = true)
        page.addView(dg)
        page.addView(section("Ключ Anthropic (перевод Claude)"))
        val an = edit(settings.anthropicKey, secret = true)
        page.addView(an)
        page.addView(section("Ключ Google Cloud Translation"))
        val gk = edit(settings.googleKey, secret = true)
        page.addView(gk)
        page.addView(section("Язык речи: multi, it, en…"))
        val lang = edit(settings.language)
        page.addView(lang)
        page.addView(section("Переводить на"))
        val target = edit(settings.target)
        page.addView(target)
        page.addView(section("Модель Claude"))
        val model = edit(settings.model)
        page.addView(model)
        page.addView(section("Закрывать фразу через, мс"))
        val force = edit(settings.forceFinalMs.toString()).apply { inputType = InputType.TYPE_CLASS_NUMBER }
        page.addView(force)

        page.addView(button("Сохранить") {
            settings.deepgramKey = dg.text.toString()
            settings.anthropicKey = an.text.toString()
            settings.googleKey = gk.text.toString()
            settings.translator = choice
            settings.language = lang.text.toString()
            settings.target = target.text.toString()
            settings.model = model.text.toString()
            force.text.toString().toIntOrNull()?.let { settings.forceFinalMs = it }
            showHome()
        })
        page.addView(button("Забыть очки (искать заново)") {
            settings.glassesAddress = ""
            showHome()
        })
    }

    // --- Permissions ---------------------------------------------------------

    private fun neededPermissions(): List<String> = buildList {
        add(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 31) {
            add(Manifest.permission.BLUETOOTH_SCAN)
            add(Manifest.permission.BLUETOOTH_CONNECT)
        } else {
            add(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
    }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }

    private fun withPermissions(action: () -> Unit) {
        val missing = neededPermissions()
        if (missing.isEmpty()) {
            action()
            // Connecting is implied by any mode: the glasses are the point.
            if (Live.glasses.value == GlassesLink.State.OFF) {
                GlassesService.send(this, GlassesService.ACTION_CONNECT)
            }
            return
        }
        onPermitted = action
        requestPermissions(missing.toTypedArray(), 1)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val action = onPermitted
        onPermitted = null
        if (neededPermissions().isEmpty() && action != null) {
            withPermissions(action)
        } else {
            Live.error.value = "Без микрофона и Bluetooth очки работать не смогут"
        }
    }

    // --- Building blocks -----------------------------------------------------

    private fun boardSummary(status: String): String? {
        if (status.isEmpty()) return null
        val view = Regex("""view=\d+\+(\d+)""").find(status)?.groupValues?.get(1) ?: return null
        return "экран ${view}px"
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun page(): LinearLayout {
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(24), dp(16), dp(32))
        }
        setContentView(ScrollView(this).apply {
            setBackgroundColor(bg)
            addView(column)
        })
        return column
    }

    private fun rounded(color: Int, outlined: Boolean = false) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(14).toFloat()
        if (outlined) setStroke(dp(2), accent)
    }

    private fun spaced(v: View, top: Int = 12): View = v.apply {
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(top) }
    }

    private fun label(s: String, size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
        text = s
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
        setPadding(0, dp(2), 0, dp(2))
    }

    private fun title(s: String) = label(s, 28f, ink, bold = true)

    private fun section(s: String) = spaced(label(s.uppercase(), 12f, muted), top = 20)

    private fun cardView() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = rounded(card)
        setPadding(dp(16), dp(16), dp(16), dp(16))
        spaced(this)
    }

    private fun tile(name: String, hint: String, onClick: () -> Unit) = TextView(this).apply {
        text = "$name\n$hint"
        textSize = 16f
        setTextColor(ink)
        background = rounded(card)
        setPadding(dp(16), dp(20), dp(16), dp(20))
        setOnClickListener { onClick() }
    }

    private fun row(vararg views: View) = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        views.forEachIndexed { i, v ->
            addView(v, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply {
                if (i > 0) leftMargin = dp(10)
            })
        }
        spaced(this, top = 10)
    }

    private fun button(s: String, onClick: () -> Unit) = Button(this).apply {
        text = s
        isAllCaps = false
        setTextColor(bg)
        background = rounded(accent)
        setOnClickListener { onClick() }
        spaced(this)
    }

    private fun small(s: String, onClick: () -> Unit) = Button(this).apply {
        text = s
        isAllCaps = false
        textSize = 13f
        setTextColor(ink)
        background = rounded(card)
        setOnClickListener { onClick() }
    }

    private fun edit(value: String, secret: Boolean = false, multiline: Boolean = false) = EditText(this).apply {
        setText(value)
        setTextColor(ink)
        setHintTextColor(muted)
        background = rounded(card)
        setPadding(dp(14), dp(12), dp(14), dp(12))
        inputType = when {
            secret -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            multiline -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            else -> InputType.TYPE_CLASS_TEXT
        }
        if (multiline) {
            minLines = 6
            gravity = Gravity.TOP or Gravity.START
        }
        spaced(this, top = 6)
    }

    private fun slider(min: Int, max: Int, value: Int, onChange: (Int) -> Unit) = SeekBar(this).apply {
        this.max = max - min
        progress = value - min
        setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(s: SeekBar, p: Int, fromUser: Boolean) {
                if (fromUser) onChange(p + min)
            }

            override fun onStartTrackingTouch(s: SeekBar) = Unit
            override fun onStopTrackingTouch(s: SeekBar) = Unit
        })
        spaced(this)
    }
}
