package com.moumantai.glasses

import android.Manifest
import android.app.ActivityManager
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.BatteryManager
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.moumantai.glasses.debug.DebugHttpServer
import com.moumantai.glasses.hardware.CameraProbe
import com.moumantai.glasses.hardware.MicProbe
import com.moumantai.glasses.hardware.VoiceStreamer
import com.moumantai.glasses.input.HudAction
import com.moumantai.glasses.input.InputEventRecord
import com.moumantai.glasses.input.TempleInputMapper
import com.moumantai.glasses.state.DeviceTelemetry
import com.moumantai.glasses.state.GlassesController
import com.moumantai.glasses.state.GlassesRoute
import com.moumantai.glasses.state.HwActionItem
import com.moumantai.glasses.transport.WebSocketGlassesTransport
import com.moumantai.glasses.ui.GlassesHudScreen
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class GlassesMainActivity : ComponentActivity() {

    companion object {
        private const val TAG = "GlassesMain"
        private const val INPUT_TAG = "GlassesInput"
        private const val DOUBLE_TAP_WINDOW_MS = 280L
        private const val NOTICE_CLEAR_DELAY_MS = 3_500L
        private const val PIXEL_COPY_TIMEOUT_MS = 2_500L
        const val EXTRA_HOST_URL = "host_url"
    }

    private sealed class PendingPermissionAction {
        data class ToolsHw(val action: HwActionItem) : PendingPermissionAction()
        data class AppSnap(val appId: String) : PendingPermissionAction()
        data class AppVoicePtt(val appId: String) : PendingPermissionAction()
    }

    private lateinit var controller: GlassesController
    private lateinit var debugServer: DebugHttpServer
    private val inputMapper = TempleInputMapper()
    private val voiceStreamer = VoiceStreamer()
    private var pendingSelectJob: Job? = null
    private var snapJob: Job? = null
    private var noticeClearJob: Job? = null

    @Volatile private var lastPhotoBytes: ByteArray? = null
    private var touchDownX = 0f
    private var touchDownY = 0f
    private var pendingPermissionAction: PendingPermissionAction? = null

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val pending = pendingPermissionAction
        pendingPermissionAction = null
        if (pending == null) return@registerForActivityResult
        if (granted) {
            when (pending) {
                is PendingPermissionAction.ToolsHw -> executeHwAction(pending.action)
                is PendingPermissionAction.AppSnap -> executeAppSnap(pending.appId)
                is PendingPermissionAction.AppVoicePtt -> startVoiceStreaming(pending.appId)
            }
        } else {
            when (pending) {
                is PendingPermissionAction.ToolsHw -> when (pending.action) {
                    HwActionItem.CAMERA_SNAP -> controller.setCameraStatus("CAMERA permission denied")
                    HwActionItem.MIC_TEST -> controller.setMicStatus("RECORD_AUDIO permission denied")
                    HwActionItem.RECONNECT -> Unit
                }
                is PendingPermissionAction.AppSnap -> {
                    controller.onSnapFailed("CAMERA permission denied")
                    scheduleClearNotice()
                }
                is PendingPermissionAction.AppVoicePtt -> {
                    controller.onVoiceEnded(sentFinal = false, error = "RECORD_AUDIO permission denied")
                    scheduleClearNotice()
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val transport = WebSocketGlassesTransport()
        controller = GlassesController(
            transport = transport,
            onHwActionRequested = { action -> requestOrRunHwAction(action) },
            onSnapToActiveApp = { appId -> requestOrRunAppSnap(appId) },
            onToggleVoicePtt = { appId, start -> handleVoicePttToggle(appId, start) },
            onCancelVoicePtt = { voiceStreamer.cancel() },
        )
        debugServer = DebugHttpServer(
            stateProvider = { controller.state.value },
            photoProvider = { lastPhotoBytes },
            screenPngProvider = { captureHudScreenshotPng() },
            onSetHostUrl = { url -> applyNewHostUrl(url) },
            onTriggerHw = { action ->
                runOnUiThread {
                    if (action == HwActionItem.RECONNECT) {
                        controller.reconnect()
                    } else {
                        requestOrRunHwAction(action)
                    }
                }
            },
        )

        refreshTelemetry()
        loadConfigAndHandleIntent(intent)

        setContent {
            val state by controller.state.collectAsState()
            GlassesHudScreen(
                state = state,
                onSelectLauncher = { controller.openLauncherIndex(it) },
                onSelectAppFocus = { controller.selectAppFocusIndex(it) },
                onSelectToolsFocus = { controller.selectToolsFocusIndex(it) },
                onBack = { controller.applyAction(HudAction.BACK) },
            )
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        loadConfigAndHandleIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        refreshTelemetry()
        if (BuildConfig.DEBUG) {
            debugServer.start()
        }
        controller.onForegroundChanged(true)
    }

    override fun onStop() {
        // Strict battery discipline: close WS + debug HTTP + camera + mic when screen turns off.
        pendingSelectJob?.cancel()
        pendingSelectJob = null
        snapJob?.cancel()
        snapJob = null
        noticeClearJob?.cancel()
        noticeClearJob = null
        voiceStreamer.cancel()
        if (BuildConfig.DEBUG) {
            debugServer.stop()
        }
        controller.onForegroundChanged(false)
        super.onStop()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val mapped = inputMapper.mapKey(event.keyCode, event.action, event.eventTime)
        val keyName = KeyEvent.keyCodeToString(event.keyCode).removePrefix("KEYCODE_")
        val actionStr = when (event.action) {
            KeyEvent.ACTION_DOWN -> "DOWN"
            KeyEvent.ACTION_UP -> "UP"
            else -> "A${event.action}"
        }
        Log.i(INPUT_TAG, "KEY $keyName(${event.keyCode}) $actionStr repeat=${event.repeatCount} -> $mapped")
        if (event.repeatCount == 0 && (event.action == KeyEvent.ACTION_DOWN || mapped != HudAction.NONE)) {
            dispatchMappedInput(
                InputEventRecord(
                    source = "KEY",
                    label = keyName,
                    code = event.keyCode,
                    action = actionStr,
                    mapped = mapped,
                    timestampMs = event.eventTime,
                ),
            )
            if (mapped != HudAction.NONE) {
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    /**
     * Double-tap `SELECT` inside any Mini-App or Tools screen acts as instant
     * `BACK` to the Launcher (so you never have to swipe all the way up to `‹ Apps`).
     * On the Launcher itself, `SELECT` fires immediately with 0ms delay.
     */
    private fun dispatchMappedInput(record: InputEventRecord) {
        if (record.mapped == HudAction.SELECT && controller.state.value.route != GlassesRoute.Launcher) {
            val activePending = pendingSelectJob
            if (activePending != null && activePending.isActive) {
                activePending.cancel()
                pendingSelectJob = null
                controller.recordInputEvent(record.copy(mapped = HudAction.BACK))
            } else {
                // Record the raw key in the debug log immediately, then fire SELECT if no 2nd tap arrives.
                controller.recordInputEvent(record.copy(mapped = HudAction.NONE))
                pendingSelectJob = lifecycleScope.launch {
                    delay(DOUBLE_TAP_WINDOW_MS)
                    pendingSelectJob = null
                    controller.applyAction(HudAction.SELECT)
                }
            }
            return
        }
        if (record.mapped != HudAction.NONE) {
            pendingSelectJob?.cancel()
            pendingSelectJob = null
        }
        controller.recordInputEvent(record)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean = handlePointerEvent("TOUCH", event) || super.onTouchEvent(event)

    override fun onGenericMotionEvent(event: MotionEvent): Boolean = handlePointerEvent("MOTION", event) || super.onGenericMotionEvent(event)

    private fun handlePointerEvent(
        source: String,
        event: MotionEvent,
    ): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                touchDownX = event.x
                touchDownY = event.y
                return true
            }
            MotionEvent.ACTION_UP -> {
                val dx = event.x - touchDownX
                val dy = event.y - touchDownY
                val mapped = TempleInputMapper.resolveTouchDelta(dx, dy)
                Log.i(INPUT_TAG, "$source dx=${dx.toInt()} dy=${dy.toInt()} -> $mapped")
                dispatchMappedInput(
                    InputEventRecord(
                        source = source,
                        label = "${dx.toInt()},${dy.toInt()}",
                        code = event.actionMasked,
                        action = "UP",
                        mapped = mapped,
                        timestampMs = event.eventTime,
                    ),
                )
                return true
            }
        }
        return false
    }

    private fun loadConfigAndHandleIntent(intent: Intent?) {
        val settings = (application as MoumantaiGlassesApplication).settings
        val overrideUrl = intent?.getStringExtra(EXTRA_HOST_URL)?.trim()?.takeIf { it.isNotEmpty() }
        lifecycleScope.launch {
            if (overrideUrl != null) {
                Log.i(TAG, "Applying host_url override: $overrideUrl")
                settings.saveServerUrl(overrideUrl)
            }
            val cfg = settings.loadOrInit()
            controller.configure(serverUrl = cfg.serverUrl, deviceId = cfg.deviceId)
        }
    }

    private fun applyNewHostUrl(url: String) {
        val settings = (application as MoumantaiGlassesApplication).settings
        lifecycleScope.launch {
            settings.saveServerUrl(url)
            val cfg = settings.loadOrInit()
            controller.configure(serverUrl = cfg.serverUrl, deviceId = cfg.deviceId)
        }
    }

    private fun refreshTelemetry() {
        val batIntent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = batIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = batIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else -1
        val status = batIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL

        val am = getSystemService(ACTIVITY_SERVICE) as ActivityManager
        val memInfo = ActivityManager.MemoryInfo()
        am.getMemoryInfo(memInfo)

        val dm = resources.displayMetrics
        controller.updateTelemetry(
            DeviceTelemetry(
                batteryPct = pct,
                isCharging = charging,
                freeRamMb = memInfo.availMem / (1024 * 1024),
                totalRamMb = memInfo.totalMem / (1024 * 1024),
                widthPx = dm.widthPixels,
                heightPx = dm.heightPixels,
                densityDpi = dm.densityDpi,
                lanIp = DebugHttpServer.findLanIpv4(),
            ),
        )
    }

    private fun requestOrRunHwAction(action: HwActionItem) {
        val perm = when (action) {
            HwActionItem.CAMERA_SNAP -> Manifest.permission.CAMERA
            HwActionItem.MIC_TEST -> Manifest.permission.RECORD_AUDIO
            HwActionItem.RECONNECT -> null
        }
        if (perm != null && ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED) {
            pendingPermissionAction = PendingPermissionAction.ToolsHw(action)
            permissionLauncher.launch(perm)
            return
        }
        executeHwAction(action)
    }

    private fun requestOrRunAppSnap(appId: String) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            pendingPermissionAction = PendingPermissionAction.AppSnap(appId)
            permissionLauncher.launch(Manifest.permission.CAMERA)
            return
        }
        executeAppSnap(appId)
    }

    private fun executeAppSnap(appId: String) {
        snapJob?.cancel()
        snapJob = lifecycleScope.launch {
            val result = CameraProbe.captureSnapshot(this@GlassesMainActivity)
            result.fold(
                onSuccess = { snap ->
                    lastPhotoBytes = snap.jpegBytes
                    val kb = snap.jpegBytes.size / 1024
                    controller.setCameraStatus("OK cam=${snap.cameraId} ${snap.width}x${snap.height} ${kb}KB ${snap.elapsedMs}ms")
                    controller.onSnapCaptured(appId, snap.jpegBytes)
                    scheduleClearNotice()
                },
                onFailure = { err ->
                    if (err is CancellationException) throw err
                    val msg = err.message ?: "Camera error"
                    controller.setCameraStatus("ERR: $msg")
                    controller.onSnapFailed(msg)
                    scheduleClearNotice()
                },
            )
        }
    }

    private fun handleVoicePttToggle(
        appId: String,
        start: Boolean,
    ) {
        if (!start) {
            voiceStreamer.stop(sendFinal = true)
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingPermissionAction = PendingPermissionAction.AppVoicePtt(appId)
            permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        startVoiceStreaming(appId)
    }

    private fun startVoiceStreaming(appId: String) {
        val started = voiceStreamer.start(
            context = this,
            onChunk = { pcm16, isFinal ->
                controller.onVoiceChunk(pcm16, isFinal)
            },
            onElapsedMs = { elapsedMs ->
                controller.onVoiceElapsed(elapsedMs)
            },
            onComplete = { sentFinal ->
                controller.onVoiceEnded(sentFinal = sentFinal)
                if (sentFinal) {
                    controller.setMicStatus("OK sent voice to $appId")
                    scheduleClearNotice()
                }
            },
            onError = { errMsg ->
                controller.onVoiceEnded(sentFinal = false, error = errMsg)
                scheduleClearNotice()
            },
        )
        if (!started && controller.state.value.isRecordingVoice) {
            controller.onVoiceEnded(sentFinal = false)
        }
    }

    private fun scheduleClearNotice() {
        runOnUiThread {
            noticeClearJob?.cancel()
            noticeClearJob = lifecycleScope.launch {
                delay(NOTICE_CLEAR_DELAY_MS)
                controller.clearHudNotice()
            }
        }
    }

    private fun captureHudScreenshotPng(): ByteArray? {
        if (isFinishing || isDestroyed) return null
        val latch = CountDownLatch(1)
        val resultRef = AtomicReference<ByteArray?>(null)
        val copyThread = HandlerThread("HudPixelCopy").apply { start() }
        val copyHandler = Handler(copyThread.looper)

        try {
            runOnUiThread {
                val w = window
                val decor = w?.decorView
                if (isFinishing || isDestroyed || decor == null || !decor.isAttachedToWindow || decor.width <= 0 || decor.height <= 0) {
                    latch.countDown()
                    return@runOnUiThread
                }
                val bitmap = Bitmap.createBitmap(decor.width, decor.height, Bitmap.Config.ARGB_8888)
                runCatching {
                    PixelCopy.request(
                        w,
                        bitmap,
                        { copyResult ->
                            try {
                                if (copyResult == PixelCopy.SUCCESS) {
                                    val out = ByteArrayOutputStream()
                                    bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
                                    resultRef.set(out.toByteArray())
                                } else {
                                    Log.w(TAG, "PixelCopy failed with code=$copyResult")
                                }
                            } finally {
                                bitmap.recycle()
                                latch.countDown()
                            }
                        },
                        copyHandler,
                    )
                }.onFailure { err ->
                    Log.w(TAG, "PixelCopy request error: ${err.message}")
                    bitmap.recycle()
                    latch.countDown()
                }
            }
            latch.await(PIXEL_COPY_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            return resultRef.get()
        } finally {
            copyThread.quitSafely()
        }
    }

    private fun executeHwAction(action: HwActionItem) {
        when (action) {
            HwActionItem.CAMERA_SNAP -> {
                controller.setCameraStatus("capturing...")
                lifecycleScope.launch {
                    val result = CameraProbe.captureSnapshot(this@GlassesMainActivity)
                    result.fold(
                        onSuccess = { snap ->
                            lastPhotoBytes = snap.jpegBytes
                            val kb = snap.jpegBytes.size / 1024
                            controller.setCameraStatus("OK cam=${snap.cameraId} ${snap.width}x${snap.height} ${kb}KB ${snap.elapsedMs}ms")
                        },
                        onFailure = { err ->
                            controller.setCameraStatus("ERR: ${err.message}")
                        },
                    )
                }
            }
            HwActionItem.MIC_TEST -> {
                controller.setMicStatus("recording 2s...")
                lifecycleScope.launch {
                    val result = MicProbe.recordSample(durationMs = 2_000L)
                    result.fold(
                        onSuccess = { r ->
                            controller.setMicStatus("OK ${r.totalSamples} smp peak=${r.peakAmplitude} ${"%.1f".format(r.rmsDb)}dB")
                        },
                        onFailure = { err ->
                            controller.setMicStatus("ERR: ${err.message}")
                        },
                    )
                }
            }
            HwActionItem.RECONNECT -> controller.reconnect()
        }
    }
}
