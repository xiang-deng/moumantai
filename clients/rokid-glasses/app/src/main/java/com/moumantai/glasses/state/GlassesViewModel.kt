package com.moumantai.glasses.state

import com.moumantai.glasses.input.HudAction
import com.moumantai.glasses.input.InputEventRecord
import com.moumantai.glasses.renderer.FlattenedFace
import com.moumantai.glasses.renderer.GlassesFaceFlattener
import com.moumantai.glasses.renderer.resolveActionArgs
import com.moumantai.glasses.transport.GlassesTransport
import com.moumantai.protocol.v1.AppInfo
import com.moumantai.protocol.v1.FaceInfo
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.UiActionStatus
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.util.UUID

sealed class GlassesRoute {
    data object Launcher : GlassesRoute()
    data class AppHud(val appId: String) : GlassesRoute()
    data object Tools : GlassesRoute()
}

enum class HwActionItem(val label: String) {
    CAMERA_SNAP("Snap Camera2"),
    MIC_TEST("Test Mic (2s)"),
    RECONNECT("Reconnect Host"),
}

data class HostAppSummary(
    val appId: String,
    val label: String,
    val faces: List<FaceInfo> = emptyList(),
)

data class DeviceTelemetry(
    val batteryPct: Int = -1,
    val isCharging: Boolean = false,
    val freeRamMb: Long = -1,
    val totalRamMb: Long = -1,
    val widthPx: Int = 480,
    val heightPx: Int = 640,
    val densityDpi: Int = 240,
    val lanIp: String? = null,
)

data class GlassesUiState(
    val route: GlassesRoute = GlassesRoute.Launcher,
    val connectionState: GlassesTransport.ConnectionState = GlassesTransport.ConnectionState.DISCONNECTED,
    val pairingCode: String? = null,
    val serverUrl: String = SettingsRepository.DEFAULT_SERVER_URL,
    val deviceId: String = "",
    val sessionId: String? = null,
    val toast: String? = null,
    val lastError: String? = null,
    val apps: List<HostAppSummary> = emptyList(),
    /** Launcher focus index: `0 until apps.size` = mini-apps, `apps.size` = Tools. */
    val launcherFocusIndex: Int = 0,
    /** Active face index inside the open mini-app. */
    val activeFaceIndex: Int = 0,
    /**
     * Content-first 1D focus index inside the open mini-app:
     *  - `0` = `[Snap POV]` only when `field-lens` is active (`hasTopSnap == true`)
     *  - [firstContentFocusIndex] until [contentFocusEnd] = interactive A2UI items in [activeFlattenedFace]
     *  - [micFocusIndex] = `[Mic]` / `● Send` push-to-talk footer control
     *  - [faceSwitcherFocusIndex] = `[Views X/Y ›]` footer control (only when `activeFaceCount > 1`)
     *
     * Back navigation uses double-tap `ENTER` (`HudAction.BACK`) with 2-level List <-> Detail popping.
     */
    val appFocusIndex: Int = 0,
    val activeFaceLabel: String = "",
    val activeFaceCount: Int = 0,
    val activeFlattenedFace: FlattenedFace? = null,
    val isSnapping: Boolean = false,
    val isRecordingVoice: Boolean = false,
    val voiceElapsedMs: Long = 0L,
    val hudNotice: String? = null,
    /** Tools screen focus index: `0` = `‹ Back`, `1..N` = [HwActionItem]. */
    val toolsFocusIndex: Int = 0,
    val inputEvents: List<InputEventRecord> = emptyList(),
    val cameraStatus: String = "idle",
    val micStatus: String = "idle",
    val telemetry: DeviceTelemetry = DeviceTelemetry(),
) {
    val hasTopSnap: Boolean
        get() = (route as? GlassesRoute.AppHud)?.appId == "field-lens"

    val snapFocusIndex: Int?
        get() = if (hasTopSnap) 0 else null

    val firstContentFocusIndex: Int
        get() = if (hasTopSnap) 1 else 0

    val contentFocusEnd: Int
        get() = firstContentFocusIndex + (activeFlattenedFace?.focusCount ?: 0)

    val micFocusIndex: Int
        get() = contentFocusEnd

    val faceSwitcherFocusIndex: Int?
        get() = if (activeFaceCount > 1) micFocusIndex + 1 else null

    val totalAppFocusSlots: Int
        get() = (faceSwitcherFocusIndex ?: micFocusIndex) + 1
}

/**
 * Pure 1D state machine for the native Moumantai Rokid Glasses client.
 *
 * Battery rule: WebSocket connects ONLY while foregrounded (`onForegroundChanged(true)`)
 * and disconnects immediately on `onForegroundChanged(false)` (`Activity.onStop`).
 */
class GlassesController(
    private val transport: GlassesTransport,
    private val onHwActionRequested: (HwActionItem) -> Unit = {},
    private val onSnapToActiveApp: (appId: String) -> Unit = {},
    private val onToggleVoicePtt: (appId: String, start: Boolean) -> Unit = { _, _ -> },
    private val onCancelVoicePtt: () -> Unit = {},
) {

    companion object {
        private const val MAX_INPUT_LOG = 12
        const val VOICE_SAMPLE_RATE = 16_000

        fun scopeForApp(appId: String): String = if (appId == "home") "home" else "app:$appId"

        fun defaultSnapPrompt(appId: String): String = when (appId) {
            "field-lens" -> "Analyze this POV photo using my active mode and decision rules, then save the capture and update the face."
            else -> "Analyze this POV photo in the context of this app."
        }
    }

    private val _state = MutableStateFlow(GlassesUiState())
    val state: StateFlow<GlassesUiState> = _state.asStateFlow()

    private var foreground = false
    private var configured = false

    @Volatile private var activeVoiceAppId: String? = null

    @Volatile private var activeVoiceMsgId: String? = null

    private val facesByApp = mutableMapOf<String, List<FaceInfo>>()
    private val updatesByAppFace = mutableMapOf<Pair<String, String>, FaceUpdateMsg>()
    private val latestUpdateByApp = mutableMapOf<String, FaceUpdateMsg>()

    init {
        transport.onConnectionState = { conn ->
            _state.update { s ->
                s.copy(
                    connectionState = conn,
                    pairingCode = if (conn == GlassesTransport.ConnectionState.CONNECTED) null else s.pairingCode,
                )
            }
        }
        transport.onPairingRequired = { code ->
            _state.update { it.copy(pairingCode = code, lastError = null) }
        }
        transport.onServerHello = { hello ->
            _state.update {
                it.copy(
                    connectionState = GlassesTransport.ConnectionState.CONNECTED,
                    sessionId = hello.session_id,
                    pairingCode = null,
                    lastError = null,
                )
            }
        }
        transport.onAppList = { msg -> handleAppList(msg.apps) }
        transport.onFaceList = { msg ->
            facesByApp[msg.app_id] = msg.faces
            rebuildActiveAppState()
        }
        transport.onFaceUpdate = { msg ->
            updatesByAppFace[msg.app_id to msg.face_id] = msg
            latestUpdateByApp[msg.app_id] = msg
            handleFaceUpdate(msg)
        }
        transport.onUiActionResult = { res ->
            val msg = when (res.status) {
                UiActionStatus.UI_ACTION_STATUS_OK -> "Done"
                UiActionStatus.UI_ACTION_STATUS_ERROR -> res.error ?: "Action failed"
                else -> res.error ?: "Sent"
            }
            _state.update { it.copy(toast = msg) }
        }
        transport.onError = { err ->
            _state.update { it.copy(lastError = "${err.code.name}: ${err.message}", toast = err.message) }
        }
    }

    fun configure(
        serverUrl: String,
        deviceId: String,
    ) {
        val changed = _state.value.serverUrl != serverUrl || _state.value.deviceId != deviceId
        configured = true
        _state.update { it.copy(serverUrl = serverUrl, deviceId = deviceId, lastError = null) }
        if (foreground && changed) connectNow()
    }

    fun updateTelemetry(telemetry: DeviceTelemetry) {
        _state.update { it.copy(telemetry = telemetry) }
    }

    fun onForegroundChanged(isForeground: Boolean) {
        if (foreground == isForeground) return
        foreground = isForeground
        if (isForeground) {
            if (configured) connectNow()
        } else {
            cancelVoicePtt()
            _state.update { it.copy(isSnapping = false) }
            transport.disconnect()
        }
    }

    fun reconnect() {
        if (configured) connectNow()
    }

    fun recordInputEvent(record: InputEventRecord) {
        _state.update { s ->
            s.copy(inputEvents = (listOf(record) + s.inputEvents).take(MAX_INPUT_LOG))
        }
        if (record.mapped != HudAction.NONE) {
            applyAction(record.mapped)
        }
    }

    fun applyAction(action: HudAction) {
        val s = _state.value
        when (action) {
            HudAction.NEXT -> stepFocus(+1)
            HudAction.PREV -> stepFocus(-1)
            HudAction.SELECT -> handleSelect()
            HudAction.BACK -> {
                if (s.isRecordingVoice) {
                    cancelVoicePtt()
                    return
                }
                when (s.route) {
                    is GlassesRoute.AppHud -> {
                        if (s.activeFaceIndex > 0) {
                            // 2-level List <-> Detail pop: return from Detail face to primary Face 0.
                            _state.update {
                                it.copy(
                                    activeFaceIndex = 0,
                                    appFocusIndex = 0,
                                    isSnapping = false,
                                    toast = null,
                                    hudNotice = null,
                                )
                            }
                            rebuildActiveAppState(preferFirstControl = true)
                        } else {
                            _state.update {
                                it.copy(
                                    route = GlassesRoute.Launcher,
                                    isSnapping = false,
                                    toast = null,
                                    hudNotice = null,
                                )
                            }
                            transport.sendViewing("home")
                        }
                    }
                    GlassesRoute.Tools -> {
                        _state.update {
                            it.copy(
                                route = GlassesRoute.Launcher,
                                toast = null,
                                hudNotice = null,
                            )
                        }
                        transport.sendViewing("home")
                    }
                    GlassesRoute.Launcher -> Unit
                }
            }
            HudAction.VOICE_DOWN -> {
                val route = s.route as? GlassesRoute.AppHud
                if (route != null && !s.isRecordingVoice) {
                    startVoicePtt(route.appId)
                }
            }
            HudAction.VOICE_UP -> {
                if (s.isRecordingVoice) {
                    stopVoicePtt(sendFinal = true)
                }
            }
            HudAction.NONE -> Unit
        }
    }

    fun openLauncherIndex(index: Int) {
        _state.update { it.copy(launcherFocusIndex = index) }
        handleSelect()
    }

    fun selectAppFocusIndex(index: Int) {
        _state.update { it.copy(appFocusIndex = index) }
        handleSelect()
    }

    fun selectToolsFocusIndex(index: Int) {
        _state.update { it.copy(toolsFocusIndex = index) }
        handleSelect()
    }

    fun setCameraStatus(status: String) {
        _state.update { it.copy(cameraStatus = status) }
    }

    fun setMicStatus(status: String) {
        _state.update { it.copy(micStatus = status) }
    }

    fun triggerSnapToActiveApp() {
        val s = _state.value
        val route = s.route as? GlassesRoute.AppHud ?: return
        if (s.isSnapping || s.isRecordingVoice) return
        _state.update { it.copy(isSnapping = true, hudNotice = "Snapping…", toast = null) }
        onSnapToActiveApp(route.appId)
    }

    fun onSnapCaptured(
        appId: String,
        jpegBytes: ByteArray,
        mimeType: String = "image/jpeg",
    ) {
        transport.sendChatInput(
            scope = scopeForApp(appId),
            text = defaultSnapPrompt(appId),
            imageData = jpegBytes,
            imageMimeType = mimeType,
        )
        _state.update { it.copy(isSnapping = false, hudNotice = "Photo sent ✓") }
    }

    fun onSnapFailed(reason: String) {
        _state.update { it.copy(isSnapping = false, hudNotice = "Snap failed: $reason") }
    }

    fun toggleVoicePtt() {
        val s = _state.value
        if (s.isRecordingVoice) {
            stopVoicePtt(sendFinal = true)
            return
        }
        val route = s.route as? GlassesRoute.AppHud ?: return
        if (s.isSnapping) return
        startVoicePtt(route.appId)
    }

    fun startVoicePtt(appId: String) {
        val s = _state.value
        if (s.isRecordingVoice || s.isSnapping) return
        activeVoiceAppId = appId
        activeVoiceMsgId = UUID.randomUUID().toString()
        _state.update {
            it.copy(
                isRecordingVoice = true,
                voiceElapsedMs = 0L,
                hudNotice = "● Listening… Tap to send",
                toast = null,
            )
        }
        onToggleVoicePtt(appId, true)
    }

    fun stopVoicePtt(sendFinal: Boolean = true) {
        if (!sendFinal) {
            cancelVoicePtt()
            return
        }
        val appId = activeVoiceAppId ?: (_state.value.route as? GlassesRoute.AppHud)?.appId ?: return
        if (!_state.value.isRecordingVoice) return
        _state.update { it.copy(hudNotice = "Sending voice…") }
        onToggleVoicePtt(appId, false)
    }

    fun cancelVoicePtt() {
        val wasRecording = _state.value.isRecordingVoice || activeVoiceAppId != null
        activeVoiceAppId = null
        activeVoiceMsgId = null
        if (wasRecording) {
            _state.update {
                it.copy(
                    isRecordingVoice = false,
                    voiceElapsedMs = 0L,
                    hudNotice = null,
                )
            }
            onCancelVoicePtt()
        }
    }

    fun onVoiceElapsed(elapsedMs: Long) {
        if (_state.value.isRecordingVoice) {
            _state.update { it.copy(voiceElapsedMs = elapsedMs) }
        }
    }

    fun onVoiceChunk(
        pcm16: ByteArray,
        isFinal: Boolean,
    ) {
        val appId = activeVoiceAppId ?: return
        val msgId = activeVoiceMsgId
        transport.sendAudioChunk(
            scope = scopeForApp(appId),
            pcm16 = pcm16,
            sampleRate = VOICE_SAMPLE_RATE,
            isFinal = isFinal,
            clientMsgId = msgId,
        )
        if (isFinal) {
            activeVoiceAppId = null
            activeVoiceMsgId = null
            _state.update {
                it.copy(
                    isRecordingVoice = false,
                    voiceElapsedMs = 0L,
                    hudNotice = "Voice sent ✓",
                )
            }
        }
    }

    fun onVoiceEnded(
        sentFinal: Boolean,
        error: String? = null,
    ) {
        activeVoiceAppId = null
        activeVoiceMsgId = null
        when {
            error != null -> _state.update {
                it.copy(
                    isRecordingVoice = false,
                    voiceElapsedMs = 0L,
                    hudNotice = error,
                    micStatus = "ERR: $error",
                )
            }
            sentFinal -> _state.update {
                it.copy(
                    isRecordingVoice = false,
                    voiceElapsedMs = 0L,
                    hudNotice = "Voice sent ✓",
                )
            }
            else -> _state.update {
                it.copy(
                    isRecordingVoice = false,
                    voiceElapsedMs = 0L,
                )
            }
        }
    }

    fun clearHudNotice() {
        _state.update {
            if (!it.isSnapping && !it.isRecordingVoice) it.copy(hudNotice = null) else it
        }
    }

    private fun connectNow() {
        val s = _state.value
        if (s.deviceId.isBlank() || s.serverUrl.isBlank()) return
        val widthDp = (s.telemetry.widthPx * 160 / s.telemetry.densityDpi.coerceAtLeast(120)).coerceAtLeast(240)
        val heightDp = (s.telemetry.heightPx * 160 / s.telemetry.densityDpi.coerceAtLeast(120)).coerceAtLeast(240)
        transport.connect(
            serverUrl = s.serverUrl,
            deviceId = s.deviceId,
            widthDp = widthDp,
            heightDp = heightDp,
        )
    }

    private fun handleAppList(rawApps: List<AppInfo>) {
        // Put user mini-apps first, then Home (if present) so daily apps are immediately focused.
        val sorted = rawApps.sortedBy { if (it.app_id == "home") 1 else 0 }
        val summaries = sorted.map { app ->
            HostAppSummary(
                appId = app.app_id,
                label = app.label.ifBlank { app.app_id },
                faces = facesByApp[app.app_id].orEmpty(),
            )
        }
        _state.update { s ->
            val maxIdx = summaries.size // +1 slot for Tools
            s.copy(
                apps = summaries,
                launcherFocusIndex = s.launcherFocusIndex.coerceIn(0, maxIdx),
            )
        }
        rebuildActiveAppState()
    }

    private fun stepFocus(delta: Int) {
        val s = _state.value
        when (s.route) {
            GlassesRoute.Launcher -> {
                val total = s.apps.size + 1 // mini-apps + Tools
                if (total <= 0) return
                val next = (s.launcherFocusIndex + delta + total) % total
                _state.update { it.copy(launcherFocusIndex = next, toast = null) }
            }
            is GlassesRoute.AppHud -> {
                val total = s.totalAppFocusSlots
                if (total <= 1) return
                val next = (s.appFocusIndex + delta).coerceIn(0, total - 1)
                _state.update {
                    it.copy(
                        appFocusIndex = next,
                        toast = null,
                        hudNotice = if (it.isRecordingVoice || it.isSnapping) it.hudNotice else null,
                    )
                }
            }
            GlassesRoute.Tools -> {
                val total = HwActionItem.entries.size + 1 // Back + actions
                val next = (s.toolsFocusIndex + delta + total) % total
                _state.update { it.copy(toolsFocusIndex = next) }
            }
        }
    }

    private fun handleSelect() {
        val s = _state.value
        when (val route = s.route) {
            GlassesRoute.Launcher -> {
                if (s.launcherFocusIndex == s.apps.size) {
                    _state.update { it.copy(route = GlassesRoute.Tools, toolsFocusIndex = 1, toast = null) }
                } else {
                    val app = s.apps.getOrNull(s.launcherFocusIndex) ?: return
                    transport.sendViewing(scopeForApp(app.appId))
                    _state.update {
                        it.copy(
                            route = GlassesRoute.AppHud(app.appId),
                            activeFaceIndex = 0,
                            appFocusIndex = 0,
                            toast = null,
                            hudNotice = null,
                        )
                    }
                    rebuildActiveAppState(preferFirstControl = true)
                }
            }
            is GlassesRoute.AppHud -> {
                // Tapping ENTER anywhere while voice recording is active stops & sends immediately.
                if (s.isRecordingVoice) {
                    stopVoicePtt(sendFinal = true)
                    return
                }
                val snapIdx = s.snapFocusIndex
                if (snapIdx != null && s.appFocusIndex == snapIdx) {
                    triggerSnapToActiveApp()
                    return
                }
                if (s.appFocusIndex == s.micFocusIndex) {
                    toggleVoicePtt()
                    return
                }
                val switcherIdx = s.faceSwitcherFocusIndex
                if (switcherIdx != null && s.appFocusIndex == switcherIdx) {
                    val nextFace = (s.activeFaceIndex + 1) % s.activeFaceCount
                    _state.update { it.copy(activeFaceIndex = nextFace, appFocusIndex = 0, toast = null) }
                    rebuildActiveAppState(preferFirstControl = true)
                    return
                }
                val flattened = s.activeFlattenedFace ?: return
                val target = flattened.actionForFocus(s.appFocusIndex) ?: return
                val face = resolveCurrentFaceUpdate(route.appId, s.activeFaceIndex) ?: return

                @Suppress("UNCHECKED_CAST")
                val faceData = (face.data_ as? Map<String, Any?>) ?: emptyMap()
                val resolvedArgs = resolveActionArgs(target.action.args, faceData, target.itemScope)
                _state.update { it.copy(toast = "Sending...") }
                transport.sendInvokeAction(
                    actionId = target.componentId,
                    args = resolvedArgs,
                    sourceFaceId = face.face_id,
                    clientCommandId = UUID.randomUUID().toString(),
                    appId = route.appId,
                    appBuild = face.stamp?.generation,
                )
            }
            GlassesRoute.Tools -> {
                if (s.toolsFocusIndex == 0) {
                    _state.update { it.copy(route = GlassesRoute.Launcher) }
                } else {
                    val item = HwActionItem.entries.getOrNull(s.toolsFocusIndex - 1) ?: return
                    if (item == HwActionItem.RECONNECT) {
                        reconnect()
                    } else {
                        onHwActionRequested(item)
                    }
                }
            }
        }
    }

    private fun handleFaceUpdate(msg: FaceUpdateMsg) {
        val s = _state.value
        val route = s.route as? GlassesRoute.AppHud
        if (route != null && route.appId == msg.app_id) {
            val roster = facesByApp[msg.app_id].orEmpty()
            val incomingIdx = roster.indexOfFirst { it.face_id == msg.face_id }
            if (incomingIdx >= 0 && incomingIdx != s.activeFaceIndex) {
                _state.update {
                    it.copy(
                        activeFaceIndex = incomingIdx,
                        appFocusIndex = 0,
                        toast = null,
                    )
                }
                rebuildActiveAppState(preferFirstControl = true)
                return
            }
        }
        rebuildActiveAppState()
    }

    private fun resolveCurrentFaceUpdate(
        appId: String,
        faceIndex: Int,
    ): FaceUpdateMsg? {
        val roster = facesByApp[appId].orEmpty()
        val chosenId = roster.getOrNull(faceIndex)?.face_id
        if (chosenId != null) {
            updatesByAppFace[appId to chosenId]?.let { return it }
        }
        return latestUpdateByApp[appId]
    }

    private fun rebuildActiveAppState(preferFirstControl: Boolean = false) {
        val s = _state.value
        val route = s.route as? GlassesRoute.AppHud ?: return
        val roster = facesByApp[route.appId].orEmpty()
        val clampedFaceIdx = if (roster.isEmpty()) 0 else s.activeFaceIndex.coerceIn(0, roster.lastIndex)
        val faceUpdate = resolveCurrentFaceUpdate(route.appId, clampedFaceIdx)
        val hasTopSnap = route.appId == "field-lens"
        val firstControlSlot = if (hasTopSnap) 1 else 0
        val flattened = faceUpdate?.let { GlassesFaceFlattener.flatten(it, firstFocusIndex = firstControlSlot) }
        val faceLabel = flattened?.topBarTitle
            ?: roster.getOrNull(clampedFaceIdx)?.label?.takeIf { it.isNotBlank() }
            ?: s.apps.firstOrNull { it.appId == route.appId }?.label
            ?: route.appId

        val contentEnd = firstControlSlot + (flattened?.focusCount ?: 0)
        val totalSlots = contentEnd + 1 + if (roster.size > 1) 1 else 0
        val nextFocus = if (preferFirstControl) {
            0
        } else {
            s.appFocusIndex.coerceIn(0, (totalSlots - 1).coerceAtLeast(0))
        }

        _state.update {
            it.copy(
                activeFaceIndex = clampedFaceIdx,
                activeFaceCount = roster.size,
                activeFaceLabel = faceLabel,
                activeFlattenedFace = flattened,
                appFocusIndex = nextFocus,
            )
        }
    }
}
