package dev.arglasses

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.Build
import android.os.ParcelUuid
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import java.util.UUID

/**
 * The glasses over Bluetooth LE. A port of src/glasses.mjs, with the radio in
 * place of the USB cable.
 *
 * The firmware speaks the Nordic UART Service: command lines are written to
 * one characteristic, replies come back as notifications on another. The
 * line protocol is exactly the one the serial port carries.
 *
 * Android allows one GATT operation in flight, so commands leave one at a
 * time from a queue. Everything public is called on the main thread, and the
 * GATT callbacks hop back onto it before touching any state.
 */
@SuppressLint("MissingPermission") // the activity asks before the service starts
class GlassesLink(
    private val context: Context,
    private val scope: CoroutineScope,
    private val settings: Settings,
    private val listener: Listener,
) {
    enum class State { OFF, SCANNING, CONNECTING, READY }

    interface Listener {
        fun onState(state: State)
        fun onLine(line: String)
    }

    var state = State.OFF
        private set

    /** Characters per panel line, learned from the board's status reply. */
    var cols = 14
        private set

    private val adapter = context.getSystemService(BluetoothManager::class.java).adapter
    private var gatt: BluetoothGatt? = null
    private var rx: BluetoothGattCharacteristic? = null
    private var mtu = 23
    private var wanted = false
    private var failures = 0

    private val queue = ArrayDeque<String>()
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private var writer: Job? = null
    @Volatile private var pendingWrite: CompletableDeferred<Boolean>? = null
    private val incoming = ByteArrayOutputStream()

    // A command has to fit the board's line buffer whole. The board reports
    // its capacity; a bigger buffer becomes headroom, not longer commands.
    private var payloadLimit = 120

    fun start() {
        // Already on it: a second connectGatt would open a second link.
        if (wanted && state != State.OFF) return
        wanted = true
        connectOrScan()
    }

    fun stop() {
        wanted = false
        stopScan()
        writer?.cancel()
        writer = null
        gatt?.disconnect()
        gatt?.close()
        gatt = null
        rx = null
        queue.clear()
        setState(State.OFF)
    }

    // --- Finding and connecting --------------------------------------------

    private fun connectOrScan() {
        if (!wanted || adapter == null || !adapter.isEnabled) {
            setState(State.OFF)
            return
        }
        val known = settings.glassesAddress
        if (known.isNotEmpty()) connect(adapter.getRemoteDevice(known)) else scan()
    }

    private val scanCallback = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            scope.launch {
                if (state != State.SCANNING) return@launch
                stopScan()
                settings.glassesAddress = result.device.address
                connect(result.device)
            }
        }
    }

    private var scanTimeout: Job? = null

    private fun scan() {
        setState(State.SCANNING)
        val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE)).build()
        val mode = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        adapter.bluetoothLeScanner?.startScan(listOf(filter), mode, scanCallback)
        scanTimeout = scope.launch {
            delay(SCAN_MS)
            if (state == State.SCANNING) {
                stopScan()
                retryLater()
            }
        }
    }

    private fun stopScan() {
        scanTimeout?.cancel()
        scanTimeout = null
        runCatching { adapter?.bluetoothLeScanner?.stopScan(scanCallback) }
    }

    private fun connect(device: BluetoothDevice) {
        setState(State.CONNECTING)
        gatt = device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
    }

    private fun retryLater() {
        if (!wanted) return
        setState(State.CONNECTING)
        scope.launch {
            delay(RETRY_MS)
            if (wanted && gatt == null && state != State.READY) connectOrScan()
        }
    }

    private val callback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            scope.launch {
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    // Ask for room to write a whole command in one packet.
                    g.requestMtu(247)
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    dropConnection(g)
                    // The remembered address may belong to glasses that are
                    // gone for good: after a few misses, look afresh.
                    if (++failures >= 3) {
                        settings.glassesAddress = ""
                        failures = 0
                    }
                    retryLater()
                }
            }
        }

        override fun onMtuChanged(g: BluetoothGatt, value: Int, status: Int) {
            scope.launch {
                if (status == BluetoothGatt.GATT_SUCCESS) mtu = value
                g.discoverServices()
            }
        }

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            scope.launch {
                val service = g.getService(SERVICE)
                val write = service?.getCharacteristic(RX_CHAR)
                val notify = service?.getCharacteristic(TX_CHAR)
                if (write == null || notify == null) {
                    // Not our glasses after all; forget it and scan.
                    settings.glassesAddress = ""
                    g.disconnect()
                    return@launch
                }
                rx = write
                g.setCharacteristicNotification(notify, true)
                val cccd = notify.getDescriptor(CCCD) ?: return@launch
                val on = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                if (Build.VERSION.SDK_INT >= 33) {
                    g.writeDescriptor(cccd, on)
                } else {
                    @Suppress("DEPRECATION")
                    cccd.value = on
                    @Suppress("DEPRECATION")
                    g.writeDescriptor(cccd)
                }
            }
        }

        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
            scope.launch {
                failures = 0
                startWriter()
                setState(State.READY)
            }
        }

        override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
            pendingWrite?.complete(status == BluetoothGatt.GATT_SUCCESS)
        }

        // Android 13 hands the value over; older versions leave it on the
        // characteristic. Each version calls only its own overload.
        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray) {
            val copy = value.copyOf()
            scope.launch { received(copy) }
        }

        @Deprecated("Android 12 and older")
        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
            @Suppress("DEPRECATION")
            val copy = c.value?.copyOf() ?: return
            scope.launch { received(copy) }
        }
    }

    private fun dropConnection(g: BluetoothGatt) {
        writer?.cancel()
        writer = null
        pendingWrite?.complete(false)
        g.close()
        if (gatt === g) gatt = null
        rx = null
        queue.clear()
    }

    // --- Replies ------------------------------------------------------------

    private fun received(bytes: ByteArray) {
        for (b in bytes) {
            if (b == '\n'.code.toByte()) {
                val line = incoming.toString(Charsets.UTF_8.name()).trim()
                incoming.reset()
                if (line.isNotEmpty()) {
                    learn(line)
                    listener.onLine(line)
                }
            } else {
                incoming.write(b.toInt())
            }
        }
    }

    // The status reply says how big the board's buffer is and which font and
    // window it draws with, which together give the line width.
    private fun learn(line: String) {
        Regex("""\brx=(\d+)""").find(line)?.let {
            val capacity = it.groupValues[1].toInt()
            if (capacity >= 32) payloadLimit = minOf(MAX_PAYLOAD, capacity - 16)
        }
        val font = Regex("""\bfont=(\d)""").find(line)?.groupValues?.get(1)?.toInt()
        val width = Regex("""\bview=\d+\+(\d+)""").find(line)?.groupValues?.get(1)?.toInt()
        if (font != null && width != null) {
            cols = maxOf(4, width / CHAR_WIDTH.getOrElse(font) { 5 })
        }
    }

    // --- Commands -----------------------------------------------------------

    private fun startWriter() {
        writer?.cancel()
        writer = scope.launch {
            while (isActive) {
                val line = queue.removeFirstOrNull()
                if (line == null) {
                    wake.receive()
                    continue
                }
                if (!writeLine(line)) break
                delay(SETTLE_MS)
            }
        }
    }

    private suspend fun writeLine(line: String): Boolean {
        val g = gatt ?: return false
        val c = rx ?: return false
        val bytes = "$line\n".toByteArray(Charsets.UTF_8)
        // A character split across packets is fine: the board reassembles
        // bytes before it looks for the newline.
        val step = maxOf(20, mtu - 3)
        var off = 0
        while (off < bytes.size) {
            val piece = bytes.copyOfRange(off, minOf(bytes.size, off + step))
            val done = CompletableDeferred<Boolean>()
            pendingWrite = done
            val started = if (Build.VERSION.SDK_INT >= 33) {
                g.writeCharacteristic(c, piece, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) ==
                    BluetoothStatusCodes.SUCCESS
            } else {
                @Suppress("DEPRECATION")
                c.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                @Suppress("DEPRECATION")
                c.value = piece
                @Suppress("DEPRECATION")
                g.writeCharacteristic(c)
            }
            if (!started) return false
            if (withTimeoutOrNull(WRITE_TIMEOUT_MS) { done.await() } != true) return false
            off += piece.size
        }
        return true
    }

    // Text written while the glasses are away would arrive as a stale burst,
    // so nothing is queued until they are connected; the service re-sends the
    // panel settings each time they come back.
    private fun send(line: String) {
        if (state != State.READY) return
        queue.addLast(line)
        wake.trySend(Unit)
    }

    /** Finalized text; long phrases become several appends. */
    fun final(text: String) = chunkWords(sanitize(text), payloadLimit).forEach { send("t $it") }

    /** In-progress text. Any interim still queued is already out of date. */
    fun interim(text: String) {
        val clean = sanitize(text)
        if (clean.isEmpty()) return
        queue.removeAll { it.startsWith("i ") }
        send("i ${tailWords(clean, payloadLimit)}")
    }

    /** The idle screen: big clock, a short label, 0-3 signal bars. */
    fun hud(clock: String, label: String, bars: Int) {
        val safe = { v: String -> sanitize(v).replace('|', ' ') }
        queue.removeAll { it.startsWith("h ") }
        send("h ${safe(clock)}|${safe(label)}|${bars.coerceIn(0, 3)}")
    }

    fun clear() {
        queue.removeAll { it.startsWith("t ") || it.startsWith("i ") }
        send("c")
    }

    fun font(index: Int) = send("f $index")
    fun contrast(value: Int) = send("b ${value.coerceIn(0, 255)}")
    fun rotate(mode: String) = send("r $mode")
    fun wave(on: Boolean) = send("a ${if (on) 1 else 0}")
    fun scrollSpeed(pxPerSecond: Int) = send("k ${pxPerSecond.coerceIn(1, 120)}")
    fun status() = send("?")

    private fun setState(s: State) {
        if (state == s) return
        state = s
        listener.onState(s)
    }

    companion object {
        val SERVICE: UUID = UUID.fromString("6E400001-B5A3-F393-E0A9-E50E24DCCA9E")
        val RX_CHAR: UUID = UUID.fromString("6E400002-B5A3-F393-E0A9-E50E24DCCA9E")
        val TX_CHAR: UUID = UUID.fromString("6E400003-B5A3-F393-E0A9-E50E24DCCA9E")
        val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        /** Glyph width of each firmware font, in pixels. */
        private val CHAR_WIDTH = intArrayOf(4, 5, 6, 6, 7)

        private const val MAX_PAYLOAD = 120
        private const val SETTLE_MS = 20L
        private const val WRITE_TIMEOUT_MS = 2000L
        private const val SCAN_MS = 15000L
        private const val RETRY_MS = 3000L
    }
}

// A newline would frame a bogus command and other control characters would
// confuse the parser, so every one of them becomes a space.
fun sanitize(text: String): String =
    text.map { if (it.code < 0x20) ' ' else it }.joinToString("").replace(Regex("\\s+"), " ").trim()

private fun bytes(s: String) = s.toByteArray(Charsets.UTF_8).size

/** Split on spaces so no chunk exceeds [limit] bytes. */
fun chunkWords(text: String, limit: Int): List<String> {
    if (text.isEmpty()) return emptyList()
    if (bytes(text) <= limit) return listOf(text)
    val out = mutableListOf<String>()
    var line = ""
    for (word in text.split(' ')) {
        val candidate = if (line.isEmpty()) word else "$line $word"
        if (bytes(candidate) <= limit) {
            line = candidate
            continue
        }
        if (line.isNotEmpty()) out.add(line)
        // A word over the limit goes out whole and the firmware hard-wraps it.
        if (bytes(word) > limit) {
            out.add(word)
            line = ""
        } else {
            line = word
        }
    }
    if (line.isNotEmpty()) out.add(line)
    return out
}

/** The last whole words that fit in [limit] bytes. */
fun tailWords(text: String, limit: Int): String {
    if (bytes(text) <= limit) return text
    val words = text.split(' ')
    var tail = ""
    for (i in words.indices.reversed()) {
        val candidate = if (tail.isEmpty()) words[i] else "${words[i]} $tail"
        if (bytes(candidate) > limit) break
        tail = candidate
    }
    return tail.ifEmpty { words.last() }
}
