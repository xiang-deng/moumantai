package com.moumantai.client.state

import android.content.Context
import android.media.AudioManager
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.moumantai.audio.AudioPlayer
import com.moumantai.client.audio.AudioConfig
import com.moumantai.client.audio.AudioRecorder
import com.moumantai.client.transport.MoumantaiTransport
import com.moumantai.client.transport.NavIntent
import com.moumantai.client.transport.NetworkMonitor
import com.moumantai.client.transport.OfflineQueue
import com.moumantai.client.util.safeLog
import com.moumantai.protocol.v1.Action
import com.moumantai.protocol.v1.AppListMsg
import com.moumantai.protocol.v1.ChatHistoryMsg
import com.moumantai.protocol.v1.ChatMessage
import com.moumantai.protocol.v1.ChatRole
import com.moumantai.protocol.v1.ChatWindowEntry
import com.moumantai.protocol.v1.ErrorMessage
import com.moumantai.protocol.v1.FaceListMsg
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.NavigateMsg
import com.moumantai.protocol.v1.ProjectionDelta
import com.moumantai.protocol.v1.ProjectionResourceKind
import com.moumantai.protocol.v1.ProjectionSnapshot
import com.moumantai.protocol.v1.ProtocolErrorCode
import com.moumantai.protocol.v1.ResetNoticeMsg
import com.moumantai.protocol.v1.Stamp
import com.moumantai.protocol.v1.TurnStatus
import com.moumantai.protocol.v1.UiActionEscalated
import com.moumantai.protocol.v1.UiActionResult
import com.moumantai.protocol.v1.UiActionStatus
import com.moumantai.protocol.v1.VoiceState
import com.moumantai.protocol.v1.VoiceStateValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID
import kotlin.math.sqrt

/**
 * A transient message, plus the one thing the user can do about it.
 *
 * [action] runs when the snackbar's button is tapped; a null [actionLabel]
 * means the notice is informational and no button is shown. Notices carry an
 * action because a tap answered `missing_inputs` or `busy` is recoverable —
 * the client already knows exactly what to re-send.
 */
data class TransientNotice(
    val text: String,
    val actionLabel: String? = null,
    val action: (() -> Unit)? = null,
)

/**
 * Central state holder for the Moumantai Android client.
 *
 * Owns the [MoumantaiTransport] instance, wires its callbacks to [StateFlow]s,
 * and processes incoming app/face messages (appList, faceList, faceUpdate, navigate)
 * to maintain [AppState] objects that the Compose UI layer observes.
 *
 * All wire types are Wire-typed `com.moumantai.protocol.v1.*` — the ViewModel
 * stores them directly, with light keying / lookups for chat-message log
 * mutations.
 */
class AppViewModel : ViewModel() {

    // -- Transport (created on connect) ---------------------------------------

    private var transport: MoumantaiTransport? = null
    private var networkMonitor: NetworkMonitor? = null
    private var offlineQueue: OfflineQueue? = null

    // -- Connection state -----------------------------------------------------

    private val _connectionState = MutableStateFlow(MoumantaiTransport.ConnectionState.DISCONNECTED)
    val connectionState: StateFlow<MoumantaiTransport.ConnectionState> = _connectionState.asStateFlow()

    /**
     * UI-facing connection indicator derived from [connectionState] with debounce
     * and offline-escalation timing. See [deriveDisplayState].
     */
    val displayState: StateFlow<DisplayState> =
        deriveDisplayState(viewModelScope, _connectionState)

    /**
     * Short pairing code while the server is rejecting this device with
     * PAIRING_REQUIRED; null once connected. Surfaced on the Config screen.
     */
    private val _pairingCode = MutableStateFlow<String?>(null)
    val pairingCode: StateFlow<String?> = _pairingCode.asStateFlow()

    private val _sessionId = MutableStateFlow<String?>(null)
    val sessionId: StateFlow<String?> = _sessionId.asStateFlow()

    private val _lastError = MutableStateFlow<ErrorMessage?>(null)

    /** Last structured error received from the server (rate_limited, session_busy, etc). */
    val lastError: StateFlow<ErrorMessage?> = _lastError.asStateFlow()

    /** True when the OS reports no reachable internet. */
    private val _isOffline = MutableStateFlow(false)
    val isOffline: StateFlow<Boolean> = _isOffline.asStateFlow()

    // -- Apps -----------------------------------------------------------------

    private val _apps = MutableStateFlow<List<AppState>>(emptyList())
    val apps: StateFlow<List<AppState>> = _apps.asStateFlow()

    private val _activeAppIndex = MutableStateFlow(0)
    val activeAppIndex: StateFlow<Int> = _activeAppIndex.asStateFlow()

    // -- Chat (for home / active app) -----------------------------------------

    private val _chatMessagesByApp = MutableStateFlow<Map<String, List<ChatMessage>>>(emptyMap())
    val chatMessagesByApp: StateFlow<Map<String, List<ChatMessage>>> = _chatMessagesByApp.asStateFlow()
    private val stampByScope = mutableMapOf<String, Stamp>()

    /**
     * Each app's current conversation, from its latest chat snapshot
     * (`ChatSnapshot.conversation_id`; empty until the scope's first turn).
     * An offline-queued send claims it as `originConversationId`, so the host
     * refuses the replay if the conversation moved on in the meantime.
     */
    private val _conversationIdByApp = MutableStateFlow<Map<String, String>>(emptyMap())

    private val _voiceState = MutableStateFlow(idleVoiceState())
    val voiceState: StateFlow<VoiceState> = _voiceState.asStateFlow()

    /**
     * Per-scope "thinking" flag. The projection's `turn_status` decides it
     * whenever the host has said anything; otherwise a scope is thinking iff
     * its last user row is pending/running.
     */
    private val _thinkingScopes = MutableStateFlow<Set<String>>(emptySet())
    val thinkingScopes: StateFlow<Set<String>> = _thinkingScopes.asStateFlow()

    /** Per-scope safety-timer handles for the escalation thinking-indicator.
     *  Cancelled when the chat-log derivation runs (typed-chat lifecycle takes
     *  over) or when a follow-up tap supersedes the timer. */
    private val thinkingScopeTimers = mutableMapOf<String, kotlinx.coroutines.Job>()

    /** Transient user-visible notices. */
    private val _transientNotice = MutableSharedFlow<TransientNotice>(replay = 0, extraBufferCapacity = 4)
    val transientNotice: SharedFlow<TransientNotice> = _transientNotice.asSharedFlow()

    /**
     * Taps awaiting a [UiActionResult], keyed by `client_command_id`, so a
     * `missing_inputs` or `busy` answer can re-send exactly the same action.
     */
    private val pendingTaps = LinkedHashMap<String, PendingTap>()

    /**
     * Disposable event: server asked the chat surface to open for a given scope.
     * Emitted when [handleUiActionEscalated] receives a [UiActionEscalated] whose
     * scope matches the currently-active app. The UI collects this and sets its
     * local `chatOpen` flag; the frame is not replayed on reconnect.
     */
    private val _openChatForScope = MutableSharedFlow<String>(replay = 0, extraBufferCapacity = 1)
    val openChatForScope: SharedFlow<String> = _openChatForScope.asSharedFlow()

    /**
     * Per-scope flash marker emitted when another device issued `/reset`.
     * The UI renders a small banner ("Conversation reset from another
     * device") while the value is non-null; [RESET_NOTICE_FLASH_MS] later
     * the key is cleared.
     *
     * Self-originated notices (requesterSessionId == our session id) are
     * suppressed — the user already knows they reset it.
     */
    private val _resetNoticeByScope = MutableStateFlow<Map<String, ResetNoticeFlash>>(emptyMap())
    val resetNoticeByScope: StateFlow<Map<String, ResetNoticeFlash>> =
        _resetNoticeByScope.asStateFlow()

    /** Timers that clear each scope's banner after [RESET_NOTICE_FLASH_MS]. */
    private val resetNoticeClearJobs = mutableMapOf<String, Job>()

    // -- Fetch-older pagination state -----------------------------------------

    enum class LoadOlderState { IDLE, LOADING, EXHAUSTED }

    data class LoadOlder(
        val state: LoadOlderState = LoadOlderState.IDLE,
        /**
         * Stamp `generation` the in-flight `fetch_older` was issued under, or
         * null when nothing is in flight. A reset or an app-row replacement
         * bumps the generation, so a page that arrives afterwards is discarded.
         */
        val inflightGeneration: Long? = null,
        val hasMore: Boolean = true,
    )

    private val _loadOlder = MutableStateFlow<Map<String, LoadOlder>>(emptyMap())
    val loadOlder: StateFlow<Map<String, LoadOlder>> = _loadOlder.asStateFlow()

    /**
     * `ChatWindowEntry.seq` of every server row an app's log holds, by row id.
     * [ChatMessage] carries no seq, so this is what tells a paged row (older
     * than the window) from one the window dropped, and its minimum is the
     * `before_seq` cursor for [sendFetchOlder]. Kept to the rows the log holds
     * by [setChatLog].
     */
    private val seqByApp = mutableMapOf<String, Map<String, Long>>()

    // -- Voice capture & playback ---------------------------------------------

    private var audioRecorder: AudioRecorder? = null
    private val audioPlayer = AudioPlayer()
    private var currentVoiceScope: String? = null

    /**
     * Last scope we handed to [MoumantaiTransport.sendViewing] from the ViewModel
     * layer. Used to deduplicate calls triggered by repeated pager events.
     * Reset to null on disconnect so the next reconnect re-announces.
     */
    private var lastSubscribedScope: String? = null

    /** Normalized RMS of the most recent audio chunk (0..1). Drives the mic-button pulse. */
    private val _micAmplitude = MutableStateFlow(0f)
    val micAmplitude: StateFlow<Float> = _micAmplitude.asStateFlow()

    /**
     * Outstanding 15s TTL timers, keyed by clientMsgId. Started on send and
     * cancelled when the projected window carries the row, or when the host
     * refuses the send. If the timer fires first, the bubble flips to local
     * status="unsent" so the UI can offer a retry.
     */
    private val optimisticTtlJobs = mutableMapOf<String, Job>()

    /**
     * Pending image bytes keyed by `clientMsgId`. Held until the projected
     * window carries the row, so [retryChatMessage] can re-attach them.
     * Bounded to the newest [PENDING_IMAGE_LIMIT]: a send that is refused or
     * times out and is never retried must not hold its bytes forever. In-memory
     * only — a retry past the bound, or after a process restart, is text-only.
     */
    private data class PendingImage(val originalText: String, val bytes: ByteArray, val mimeType: String)
    private val pendingImageByMsgId = LinkedHashMap<String, PendingImage>()

    // VAD state — tracked per capture session
    private var captureStartMs = 0L
    private var lastVoiceMs = 0L
    private var hasDetectedVoice = false

    // -- Public API -----------------------------------------------------------

    /**
     * Trigger a "load older messages" page fetch for [scope]. No-op while
     * a request is already in-flight ([LoadOlderState.LOADING]) or the server
     * confirmed there are no more older entries ([LoadOlderState.EXHAUSTED]),
     * and while not connected — a request that cannot leave the device would
     * leave the scope LOADING with no answer to end it.
     *
     * Uses the oldest seq the log holds ([seqByApp]) as the `before_seq`
     * cursor; 0 when it holds none (the host treats 0 as "the newest page").
     */
    fun loadOlderChat(scope: String) {
        val current = _loadOlder.value[scope] ?: LoadOlder()
        if (current.state != LoadOlderState.IDLE) return
        if (_connectionState.value != MoumantaiTransport.ConnectionState.CONNECTED) return

        val appId = scopeToAppId(scope)
        val beforeSeq = seqByApp[appId]?.values?.minOrNull() ?: 0L
        _loadOlder.value = _loadOlder.value + (
            scope to current.copy(
                state = LoadOlderState.LOADING,
                inflightGeneration = stampByScope[scope]?.generation ?: 0L,
            )
            )
        transport?.sendFetchOlder(scope, beforeSeq, 50)
    }

    /**
     * Give up on every in-flight "load older" request, back to IDLE, for when
     * its answer can no longer come: the socket it was asked on is gone, or an
     * error came back in its place (`fetch_older` carries no id to correlate
     * one by). A page that lands after all is discarded by [handleChatHistory].
     */
    private fun abandonLoadOlder() {
        _loadOlder.update { byScope ->
            byScope.mapValues { (_, lo) ->
                if (lo.state == LoadOlderState.LOADING) {
                    lo.copy(state = LoadOlderState.IDLE, inflightGeneration = null)
                } else {
                    lo
                }
            }
        }
    }

    /**
     * Connect to the Moumantai server at the given WebSocket URL.
     *
     * @param deviceClass "phone" / "watch" / "iot-small" / "hmi-panel" — drives
     *   component filtering server-side. If null, transport default applies.
     * @param widthDp / heightDp — screen dimensions in dp.
     */
    fun connect(
        serverUrl: String,
        deviceClass: String? = null,
        widthDp: Int? = null,
        heightDp: Int? = null,
        appContext: Context? = null,
        deviceId: String,
    ) {
        transport?.disconnect()
        if (appContext != null) {
            if (offlineQueue == null) offlineQueue = OfflineQueue(appContext)
            audioPlayer.bindAudioManager(appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager)
            if (networkMonitor == null) {
                val nm = NetworkMonitor(appContext)
                networkMonitor = nm
                nm.onAvailable = { transport?.reconnectNow() }
                nm.start()
                viewModelScope.launch {
                    nm.isOnline.collect { _isOffline.value = !it }
                }
            }
        }

        val t = MoumantaiTransport(serverUrl)
        transport = t
        wireTransportCallbacks(t)
        if (deviceClass != null && widthDp != null && heightDp != null) {
            t.connect(deviceClass = deviceClass, width = widthDp, height = heightDp, deviceId = deviceId)
        } else {
            t.connect(deviceId = deviceId)
        }
    }

    /**
     * Disconnect from the server and clean up.
     */
    fun disconnect() {
        networkMonitor?.stop()
        networkMonitor = null
        transport?.disconnect()
        transport = null
        _connectionState.value = MoumantaiTransport.ConnectionState.DISCONNECTED
        abandonLoadOlder()
    }

    /** App foreground state — gates pairing-poll battery use (see transport). */
    fun setForeground(fg: Boolean) {
        transport?.setForeground(fg)
    }

    /**
     * Switch the active app by pager index.
     */
    fun switchApp(index: Int) {
        val appList = _apps.value
        if (index < 0 || index >= appList.size) return
        _activeAppIndex.value = index
        evictInactiveApps(index, NEIGHBOR_WINDOW)
        val newScope = appIdToScope(appList[index].appId)
        if (newScope != lastSubscribedScope) {
            transport?.sendViewing(newScope)
            lastSubscribedScope = newScope
        }
    }

    /**
     * Switch the active face within the current app by index. Clears the
     * `$form` scope of the face we're leaving — drafts don't survive nav.
     */
    fun switchFace(appId: String, faceIndex: Int) {
        val appList = _apps.value
        val app = appList.firstOrNull { it.appId == appId } ?: return
        if (faceIndex < 0 || faceIndex >= app.faces.size) return
        val leaving = app.faces.getOrNull(app.activeFaceIndex)
        updateApp(appId) { current ->
            val faces = current.faces.mapIndexed { i, f ->
                if (leaving != null &&
                    i == current.activeFaceIndex &&
                    i != faceIndex &&
                    f.faceId == leaving.faceId &&
                    f.form.isNotEmpty()
                ) {
                    f.copy(form = emptyMap())
                } else {
                    f
                }
            }
            current.copy(activeFaceIndex = faceIndex, faces = faces)
        }
    }

    /**
     * Write a value to a specific face's per-face `$form` scope. Preserved
     * across face refreshes; cleared on navigation.
     */
    fun setFormValue(appId: String, faceId: String, key: String, value: Any?) {
        updateApp(appId) { app ->
            app.copy(
                faces = app.faces.map { f ->
                    if (f.faceId == faceId) f.copy(form = f.form + (key to value)) else f
                },
            )
        }
    }

    /**
     * Convenience: write `key = value` to the *active* face's `$form` scope.
     * Used by the renderer's `LocalFormSetter` Compose hook — no need for
     * the renderer to know which app/face is active.
     */
    fun setFormValueOnActiveFace(key: String, value: Any?) {
        val appList = _apps.value
        val app = appList.getOrNull(_activeAppIndex.value) ?: return
        val face = app.faces.getOrNull(app.activeFaceIndex) ?: return
        setFormValue(app.appId, face.faceId, key, value)
    }

    /**
     * Dispatch a UI action through the server.
     *
     * [componentId] — not the tool name — is what goes out as `action_id`: the
     * server's face registry indexes components, and the same tool wired to two
     * controls is two taps that only the component id tells apart.
     *
     * Resolves any `{path: "..."}` placeholders inside `args` against face
     * data + itemScope + per-face `/$form/...` before sending. Generates a
     * fresh `client_command_id` (UUID) per dispatch.
     */
    fun sendAction(componentId: String, action: Action?, itemScope: Map<String, Any?>? = null) {
        if (action == null || action.tool.isEmpty()) return
        val appList = _apps.value
        val app = appList.getOrNull(_activeAppIndex.value) ?: return
        val face = app.faces.getOrNull(app.activeFaceIndex) ?: return
        // Offline, the tap is dropped and the user told, as on the PWA. It is
        // not queued: it names the screen and the build it was made on, and a
        // replay after the outage would run against whatever is there by then.
        if (_connectionState.value != MoumantaiTransport.ConnectionState.CONNECTED) {
            _transientNotice.tryEmit(TransientNotice(OFFLINE_TAP_NOTICE))
            return
        }
        val resolved = resolveActionArgs(action.args, face.data, face.form, itemScope)
        val clientCommandId = UUID.randomUUID().toString()
        rememberTap(
            clientCommandId,
            PendingTap(
                actionId = componentId,
                inputs = resolved,
                faceId = face.faceId,
                appId = app.appId,
                appBuild = face.appBuild,
                askAgentText = action.ask_agent,
            ),
        )
        transport?.sendInvokeAction(
            actionId = componentId,
            args = resolved,
            sourceFaceId = face.faceId,
            clientCommandId = clientCommandId,
            appId = app.appId,
            appBuild = face.appBuild,
            // `ask` stays unset: the control's own `ask_agent` is what the
            // server consults when validation fails, and a tap carrying
            // every required input should just run. The client asserts
            // `ask` only when the user picks the escalation on a
            // `missing_inputs` notice.
        )
    }

    /** Hold [image] for a retry of [clientMsgId]; the oldest beyond [PENDING_IMAGE_LIMIT] is let go. */
    private fun holdImage(clientMsgId: String, image: PendingImage) {
        pendingImageByMsgId[clientMsgId] = image
        while (pendingImageByMsgId.size > PENDING_IMAGE_LIMIT) {
            pendingImageByMsgId.remove(pendingImageByMsgId.keys.first())
        }
    }

    /**
     * Remember a tap until its [UiActionResult] lands. Bounded: a server that
     * never answers must not grow this forever.
     */
    private fun rememberTap(clientCommandId: String, tap: PendingTap) {
        pendingTaps[clientCommandId] = tap
        while (pendingTaps.size > PENDING_TAP_LIMIT) {
            pendingTaps.remove(pendingTaps.keys.first())
        }
    }

    /**
     * Whether a remembered tap may still be re-sent.
     *
     * `InvokeActionMsg` names only the face; the host resolves the rest against
     * what this device says it is viewing. A "Retry" or an escalation the user
     * picks AFTER swiping to another app would run the remembered action
     * against the app now on screen, so the tap's own app must still be active.
     */
    internal fun canResendTap(tap: PendingTap): Boolean {
        val activeAppId = _apps.value.getOrNull(_activeAppIndex.value)?.appId ?: "home"
        return tap.appId == activeAppId
    }

    /** Re-send a remembered tap under a fresh command id. */
    private fun resendTap(tap: PendingTap, ask: Boolean) {
        if (!canResendTap(tap)) {
            _transientNotice.tryEmit(TransientNotice("Open ${tap.appId} again to retry that action."))
            return
        }
        val t = transport ?: return
        val clientCommandId = UUID.randomUUID().toString()
        rememberTap(clientCommandId, tap)
        t.sendInvokeAction(
            actionId = tap.actionId,
            args = tap.inputs,
            sourceFaceId = tap.faceId,
            clientCommandId = clientCommandId,
            appId = tap.appId,
            appBuild = tap.appBuild,
            ask = if (ask) true else null,
        )
    }

    private fun resolveActionArgs(
        args: Map<String, *>?,
        faceData: Map<String, Any?>,
        form: Map<String, Any?>,
        itemScope: Map<String, Any?>?,
    ): Map<String, Any?>? {
        if (args == null) return null
        return args.mapValues { (_, v) -> resolveActionValue(v, faceData, form, itemScope) }
    }

    /**
     * Walk a Struct value and substitute `{path: "..."}` placeholders.
     *   - `/$form/<key>`            → form scope
     *   - `$.<field>` or `<field>`  → itemScope (list row)
     *   - `/...`                    → JSON-Pointer into face data
     */
    private fun resolveActionValue(
        value: Any?,
        faceData: Map<String, Any?>,
        form: Map<String, Any?>,
        itemScope: Map<String, Any?>?,
    ): Any? {
        if (value == null) return null
        if (value is Map<*, *>) {
            val maybePath = value["path"]
            if (maybePath is String && value.size == 1) {
                return resolvePath(maybePath, faceData, form, itemScope)
            }
            @Suppress("UNCHECKED_CAST")
            return (value as Map<String, Any?>).mapValues { (_, v) ->
                resolveActionValue(v, faceData, form, itemScope)
            }
        }
        if (value is List<*>) {
            return value.map { resolveActionValue(it, faceData, form, itemScope) }
        }
        return value
    }

    private fun resolvePath(
        path: String,
        faceData: Map<String, Any?>,
        form: Map<String, Any?>,
        itemScope: Map<String, Any?>?,
    ): Any? {
        if (path.startsWith("/\$form/")) {
            return form[path.removePrefix("/\$form/")]
        }
        if (path.startsWith("/")) {
            return resolveJsonPointer(faceData, path)
        }
        if (itemScope != null) {
            val key = if (path.startsWith("$.")) path.removePrefix("$.") else path
            return itemScope[key]
        }
        return faceData[path]
    }

    private fun resolveJsonPointer(root: Map<String, Any?>, pointer: String): Any? {
        if (pointer.isEmpty() || pointer == "/") return root
        var cur: Any? = root
        for (raw in pointer.removePrefix("/").split("/")) {
            val key = raw.replace("~1", "/").replace("~0", "~")
            cur = when (cur) {
                is Map<*, *> -> cur[key]
                is List<*> -> cur.getOrNull(key.toIntOrNull() ?: return null)
                else -> return null
            }
        }
        return cur
    }

    /**
     * Send a text (and optional image) chat message. Intercepts `/reset`.
     * For normal turns, stamps a fresh `clientMsgId` onto an optimistic bubble.
     *
     * @param imageBytes JPEG-encoded image from [com.moumantai.client.camera.CameraCapture].
     *   Optimistic bubble shows `"[image]"` when text is empty, matching the server broadcast.
     * @param mimeType MIME type for [imageBytes] (default `"image/jpeg"`).
     */
    fun sendChatInput(
        scope: String,
        text: String,
        imageBytes: ByteArray? = null,
        mimeType: String = "image/jpeg",
    ) {
        val trimmed = text.trim()
        if (trimmed.equals("/reset", ignoreCase = true)) {
            val connected = _connectionState.value == MoumantaiTransport.ConnectionState.CONNECTED
            if (connected) {
                transport?.sendResetConversation(scope)
            } else {
                _transientNotice.tryEmit(TransientNotice("Reset works only while connected."))
            }
            return
        }

        if (text.isEmpty() && imageBytes == null) return

        val appId = scopeToAppId(scope)
        val clientMsgId = java.util.UUID.randomUUID().toString()
        val connected = _connectionState.value == MoumantaiTransport.ConnectionState.CONNECTED
        // Same rule as server's runUserTurn — keeps the optimistic bubble
        // text identical to what the server will broadcast back.
        val displayText = text.ifEmpty { if (imageBytes != null) "[image]" else "" }
        val userMsg = ChatMessage(
            id = "$LOCAL_ID_PREFIX$clientMsgId",
            scope = scope,
            conversation_id = _conversationIdByApp.value[appId] ?: "",
            role = com.moumantai.protocol.v1.ChatRole.CHAT_ROLE_USER,
            text = displayText,
            timestamp = java.time.Instant.now().toString(),
            client_msg_id = clientMsgId,
            // Optimistic pending status when we're actually sending so the
            // thinking indicator derivation lights up immediately.
            status = if (connected) TurnStatus.TURN_STATUS_PENDING else null,
        )
        appendChatMessage(appId, userMsg)
        refreshThinkingForScope(scope)

        // Hold image bytes for the retry window; released on server-echo reconciliation.
        if (imageBytes != null) holdImage(clientMsgId, PendingImage(text, imageBytes, mimeType))

        val originConv = _conversationIdByApp.value[appId]?.takeIf { it.isNotEmpty() }
        if (connected) {
            transport?.sendChatInput(scope, text, clientMsgId, imageBytes, mimeType)
            scheduleOptimisticTtl(appId, scope, clientMsgId)
        } else {
            offlineQueue?.enqueueChatInput(
                scope = scope,
                text = text,
                clientMsgId = clientMsgId,
                originConversationId = originConv,
                imageBytes = imageBytes,
                imageMimeType = if (imageBytes != null) mimeType else null,
            )
        }
    }

    /**
     * Start capturing audio from the microphone and streaming it to the server.
     */
    fun startVoiceCapture(scope: String, recorder: AudioRecorder) {
        if (_voiceState.value.state != VoiceStateValue.VOICE_STATE_VALUE_IDLE) return
        if (_connectionState.value != MoumantaiTransport.ConnectionState.CONNECTED) return

        val t = transport ?: return
        audioRecorder = recorder
        currentVoiceScope = scope

        captureStartMs = System.currentTimeMillis()
        lastVoiceMs = captureStartMs
        hasDetectedVoice = false
        _micAmplitude.value = 0f

        val started = recorder.start { chunk ->
            val rms = computeRms(chunk)
            _micAmplitude.value = rms

            t.sendAudioInput(
                data = chunk,
                format = AudioConfig.FORMAT,
                sampleRate = AudioConfig.SAMPLE_RATE,
                final = false,
                scope = scope,
            )

            val now = System.currentTimeMillis()
            if (rms >= AudioConfig.VAD_VOICE_THRESHOLD) {
                hasDetectedVoice = true
                lastVoiceMs = now
            }
            val silenceTooLong = hasDetectedVoice &&
                (now - lastVoiceMs) >= AudioConfig.VAD_SILENCE_TIMEOUT_MS
            val overMaxDuration = (now - captureStartMs) >= AudioConfig.MAX_UTTERANCE_MS
            if (silenceTooLong || overMaxDuration) {
                viewModelScope.launch(Dispatchers.Main) { stopVoiceCapture() }
            }
        }

        if (started) {
            _voiceState.value = VoiceState(state = VoiceStateValue.VOICE_STATE_VALUE_LISTENING)
        } else {
            audioRecorder = null
            currentVoiceScope = null
            _micAmplitude.value = 0f
        }
    }

    /**
     * RMS of a PCM16 little-endian mono chunk, normalized to 0..1.
     */
    private fun computeRms(pcm: ByteArray): Float {
        if (pcm.size < 2) return 0f
        var sum = 0.0
        var count = 0
        var i = 0
        while (i + 1 < pcm.size) {
            val lo = pcm[i].toInt() and 0xff
            val hi = pcm[i + 1].toInt()
            val sample = (hi shl 8) or lo
            sum += (sample * sample).toDouble()
            count++
            i += 2
        }
        if (count == 0) return 0f
        val rms = sqrt(sum / count)
        return (rms / 32768.0).toFloat().coerceIn(0f, 1f)
    }

    /**
     * Stop recording and send the final audio chunk.
     */
    fun stopVoiceCapture() {
        val recorder = audioRecorder ?: return
        val scope = currentVoiceScope ?: return

        val finalChunk = recorder.stop()
        audioRecorder = null
        _micAmplitude.value = 0f
        currentVoiceScope = null

        if (_voiceState.value.state != VoiceStateValue.VOICE_STATE_VALUE_LISTENING) return

        val t = transport
        val connected = _connectionState.value == MoumantaiTransport.ConnectionState.CONNECTED
        if (t != null && connected) {
            t.sendAudioInput(
                data = finalChunk,
                format = AudioConfig.FORMAT,
                sampleRate = AudioConfig.SAMPLE_RATE,
                final = true,
                scope = scope,
            )
            _voiceState.value = VoiceState(state = VoiceStateValue.VOICE_STATE_VALUE_THINKING)
        } else {
            _voiceState.value = idleVoiceState()
        }
    }

    /**
     * Interrupt current voice playback and return to idle.
     */
    fun interruptPlayback() {
        audioPlayer.stop()
        _voiceState.value = idleVoiceState()
    }

    /**
     * Reset voice state to idle. Used for error recovery or cleanup.
     */
    fun resetVoiceState() {
        audioRecorder?.stop()
        audioRecorder = null
        audioPlayer.stop()
        currentVoiceScope = null
        _micAmplitude.value = 0f
        _voiceState.value = idleVoiceState()
    }

    override fun onCleared() {
        super.onCleared()
        resetVoiceState()
        disconnect()
    }

    // -- Transport callback wiring --------------------------------------------

    private fun wireTransportCallbacks(t: MoumantaiTransport) {
        t.navIntentProvider = {
            val list = _apps.value
            val idx = _activeAppIndex.value
            val app = list.getOrNull(idx)
            val appId = app?.appId
            val faceId = app?.faces?.getOrNull(app.activeFaceIndex)?.faceId
            NavIntent(currentAppId = appId, currentFaceId = faceId)
        }

        t.onConnectionState = { state ->
            _connectionState.value = state
            if (state != MoumantaiTransport.ConnectionState.CONNECTED) abandonLoadOlder()
            if (state == MoumantaiTransport.ConnectionState.DISCONNECTED) {
                if (_voiceState.value.state != VoiceStateValue.VOICE_STATE_VALUE_IDLE) resetVoiceState()
                lastSubscribedScope = null
            }
            if (state == MoumantaiTransport.ConnectionState.CONNECTED) {
                _pairingCode.value = null
                flushOfflineQueue()
            }
        }

        t.onPairingRequired = { code ->
            _pairingCode.value = code
        }

        t.onServerHello = { hello ->
            _sessionId.value = hello.session_id
        }

        t.onError = { err -> handleTransportError(err) }
        t.onUiActionEscalated = { msg -> handleUiActionEscalated(msg) }
        t.onUiActionResult = { msg -> handleUiActionResult(msg) }
        t.onChatHistory = { msg -> handleChatHistory(msg) }

        t.onAppList = { msg -> handleAppList(msg) }
        t.onFaceList = { msg -> handleFaceList(msg) }
        t.onFaceUpdate = { msg -> handleFaceUpdate(msg) }
        t.onNavigate = { msg -> handleNavigate(msg) }

        t.onProjectionSnapshot = { msg -> handleProjectionSnapshot(msg) }
        t.onProjectionDelta = { msg -> handleProjectionDelta(msg) }
        t.onResetNotice = { msg -> handleResetNotice(msg) }

        t.onVoiceState = { state ->
            _voiceState.value = state
        }

        t.onAudioChunk = { data, isFinal, format, sampleRate ->
            if (_voiceState.value.state == VoiceStateValue.VOICE_STATE_VALUE_THINKING) {
                _voiceState.value = VoiceState(state = VoiceStateValue.VOICE_STATE_VALUE_SPEAKING)
            }
            audioPlayer.play(data, format, sampleRate)
            if (isFinal && !audioPlayer.isPlaying()) {
                _voiceState.value = idleVoiceState()
            }
        }
    }

    // -- Message handlers -----------------------------------------------------

    private fun handleAppList(msg: AppListMsg) {
        val current = _apps.value
        val newApps = msg.apps.sortedBy { it.position }.map { info ->
            val existing = current.find { it.appId == info.app_id }
            AppState(
                appId = info.app_id,
                label = info.label,
                icon = info.icon,
                position = info.position,
                faces = existing?.faces ?: emptyList(),
                activeFaceIndex = existing?.activeFaceIndex ?: 0,
            )
        }
        _apps.value = newApps

        if (_activeAppIndex.value >= newApps.size && newApps.isNotEmpty()) {
            _activeAppIndex.value = newApps.size - 1
        }
    }

    private fun handleFaceList(msg: FaceListMsg) {
        updateApp(msg.app_id) { app ->
            val newFaces = msg.faces.sortedBy { it.position }.map { info ->
                val existing = app.faces.find { it.faceId == info.face_id }
                FaceState(
                    faceId = info.face_id,
                    label = info.label,
                    position = info.position,
                    components = existing?.components ?: emptyMap(),
                    data = existing?.data ?: emptyMap(),
                    form = existing?.form ?: emptyMap(),
                )
            }
            app.copy(
                faces = newFaces,
                activeFaceIndex = if (app.activeFaceIndex >= newFaces.size) 0 else app.activeFaceIndex,
            )
        }
    }

    private fun handleFaceUpdate(msg: FaceUpdateMsg) {
        try {
            val newComponents = msg.components.associateBy { it.id }

            // STRUCT_MAP decodes into Map<String, *> — pass through to the
            // renderer's data model unchanged (the resolver navigates through
            // nested maps and lists).
            @Suppress("UNCHECKED_CAST")
            val newData = (msg.data_ ?: emptyMap<String, Any?>()) as Map<String, Any?>

            // The app row's build, as this client last saw it. Echoed back on
            // every tap (`app_build`) so the server can refuse a tap aimed at a
            // row it has already replaced. A frame with no stamp makes no claim,
            // so keep whatever the face already had rather than asserting 0.
            val newAppBuild = msg.stamp?.generation

            updateApp(msg.app_id) { app ->
                val faceIndex = app.faces.indexOfFirst { it.faceId == msg.face_id }
                if (faceIndex == -1) {
                    app.copy(
                        faces = app.faces + FaceState(
                            faceId = msg.face_id,
                            components = newComponents,
                            data = newData,
                            appBuild = newAppBuild,
                        ),
                    )
                } else {
                    val updatedFaces = app.faces.toMutableList()
                    updatedFaces[faceIndex] = app.faces[faceIndex].copy(
                        components = newComponents,
                        data = newData,
                        appBuild = newAppBuild ?: app.faces[faceIndex].appBuild,
                    )
                    app.copy(faces = updatedFaces)
                }
            }
        } catch (e: Exception) {
            safeLog("AppViewModel", "Failed to handle faceUpdate", e)
        }
    }

    private fun handleProjectionSnapshot(msg: ProjectionSnapshot) {
        val resource = msg.resource ?: return
        if (resource.kind != ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT) return
        val stamp = msg.stamp ?: return
        val chat = msg.chat ?: return
        // Only a snapshot names the conversation: it changes only when the
        // scope rebinds, and a rebind always publishes a snapshot.
        _conversationIdByApp.value = _conversationIdByApp.value + (scopeToAppId(resource.scope) to chat.conversation_id)
        applyChatProjection(
            scope = resource.scope,
            stamp = stamp,
            entries = chat.entries,
            snapshotHasMore = chat.has_more,
            turnStatus = chat.turn_status,
        )
    }

    private fun handleProjectionDelta(msg: ProjectionDelta) {
        val resource = msg.resource ?: return
        if (resource.kind != ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT) return
        val stamp = msg.stamp ?: return
        val chat = msg.chat ?: return
        val local = stampByScope[resource.scope]
        if (
            local == null ||
            local.epoch != stamp.epoch ||
            local.generation != stamp.generation ||
            stamp.revision != local.revision + 1
        ) {
            transport?.sendProjectionSnapshotRequest(resource.scope)
            return
        }
        applyChatProjection(
            scope = resource.scope,
            stamp = stamp,
            entries = chat.entries,
            snapshotHasMore = null,
            turnStatus = chat.turn_status,
        )
    }

    /**
     * Apply one projected chat window. Since T5.5 the payload is a typed
     * `ChatSnapshot` / `ChatDelta` rather than JSON bytes.
     *
     * @param snapshotHasMore `ChatSnapshot.has_more`; null for a delta, which
     *   carries no paging hint. On a snapshot for a NEW `(epoch, generation)`
     *   this seeds the load-older state machine — without that seed `hasMore`
     *   stayed at its optimistic default and EXHAUSTED was unreachable, so no
     *   client ever showed "beginning of conversation".
     * @param turnStatus server turn state for the scope. Server state, not an
     *   echo of this device's own request, so a second device that never sent
     *   the prompt still renders "thinking".
     */
    private fun applyChatProjection(
        scope: String,
        stamp: Stamp,
        entries: List<ChatWindowEntry>,
        snapshotHasMore: Boolean?,
        turnStatus: TurnStatus,
    ) {
        val previous = stampByScope[scope]
        val rebound = previous == null ||
            previous.epoch != stamp.epoch ||
            previous.generation != stamp.generation
        stampByScope[scope] = stamp
        val appId = scopeToAppId(scope)
        val oldList = _chatMessagesByApp.value[appId].orEmpty()
        val serverEntries = entries.map { e ->
            ChatMessage(
                id = e.id,
                scope = scope,
                role = e.role,
                text = e.text,
                timestamp = e.created_at,
                client_msg_id = e.client_msg_id,
                status = e.status,
                failure_reason = e.failure_reason,
                origin_device_id = e.origin_device_id,
            )
        }
        // The window is authoritative for every row it covers. Two kinds of
        // held row survive it, the PWA's `mergeWindow` rule:
        //  - a row older than the window's first seq: a "load older" page, or
        //    one that scrolled out of an earlier window. The window is only the
        //    visible tail; replacing wholesale would undo the user's scroll-back.
        //    A rebind drops them: they belong to another log.
        //  - this device's own optimistic bubble, until the window carries its
        //    send. A server row carries a `client_msg_id` too, so that alone
        //    would keep every user row across a reset.
        val oldest = entries.minOfOrNull { it.seq }
        val heldSeqs = if (rebound) emptyMap() else seqByApp[appId].orEmpty()
        val paged = if (oldest == null) {
            emptyList()
        } else {
            oldList.filter { m -> heldSeqs[m.id]?.let { it < oldest } == true }
        }
        val serverClientMsgIds = serverEntries.mapNotNullTo(HashSet<String>()) { it.client_msg_id }
        val preservedOptimistic = oldList.filter {
            it.id.startsWith(LOCAL_ID_PREFIX) && it.client_msg_id !in serverClientMsgIds
        }
        setChatLog(
            appId,
            paged + serverEntries + preservedOptimistic,
            heldSeqs + entries.associate { it.id to it.seq },
        )
        // A row in the window is committed server-side: its send is settled.
        for (id in serverClientMsgIds) {
            cancelOptimisticTtl(id)
            pendingImageByMsgId.remove(id)
        }

        // A rebind re-seeds the paging state from the window itself.
        if (rebound) {
            _loadOlder.value = _loadOlder.value + (
                scope to LoadOlder(
                    state = if (snapshotHasMore == false) {
                        LoadOlderState.EXHAUSTED
                    } else {
                        LoadOlderState.IDLE
                    },
                    inflightGeneration = null,
                    hasMore = snapshotHasMore ?: true,
                )
                )
        }

        refreshThinkingForScope(scope, turnStatus)
    }

    /**
     * Handle a paged history response for a [loadOlderChat] request. Prepends
     * new entries (existing ids skipped — in-memory status may be newer).
     *
     * Discards a page that belongs to a log this client no longer holds: either
     * nothing is in flight for the scope, or the scope was rebound (reset, new
     * app generation) after the request went out. The stamp `generation` is the
     * one signal for that.
     */
    private fun handleChatHistory(msg: ChatHistoryMsg) {
        val appId = scopeToAppId(msg.scope)
        val lo = _loadOlder.value[msg.scope]
        val generation = stampByScope[msg.scope]?.generation ?: 0L

        if (lo == null ||
            lo.state != LoadOlderState.LOADING ||
            lo.inflightGeneration != generation
        ) {
            return
        }

        // Prepend entries, deduping by id. Existing entries take precedence:
        // the projected window is newer than any page of history.
        val existing = _chatMessagesByApp.value[appId].orEmpty()
        val existingIds = existing.mapTo(HashSet(existing.size)) { it.id }
        // A page that does not fit under [CHAT_LOG_CAP] keeps its newest rows,
        // the ones adjacent to what the log holds so there is no gap, and ends
        // paging: the device holds all the scrollback it will.
        val fresh = msg.entries.filter { it.id !in existingIds }
        val kept = fresh.takeLast((CHAT_LOG_CAP - existing.size).coerceAtLeast(0))
        val newEntries = kept
            .map { e ->
                ChatMessage(
                    id = e.id,
                    scope = msg.scope,
                    conversation_id = msg.conversation_id,
                    role = e.role,
                    text = e.text,
                    timestamp = e.created_at,
                    client_msg_id = e.client_msg_id,
                    status = e.status,
                    failure_reason = e.failure_reason,
                    origin_device_id = e.origin_device_id,
                )
            }
        if (newEntries.isNotEmpty()) {
            setChatLog(appId, newEntries + existing, seqByApp[appId].orEmpty() + kept.associate { it.id to it.seq })
        }

        // Advance state machine.
        val hasMore = msg.has_more && kept.size == fresh.size
        _loadOlder.value = _loadOlder.value + (
            msg.scope to LoadOlder(
                state = if (hasMore) LoadOlderState.IDLE else LoadOlderState.EXHAUSTED,
                inflightGeneration = null,
                hasMore = hasMore,
            )
            )
    }

    /**
     * Another-device `/reset` landed on this scope. Flash a banner.
     *
     * This handler only drives the banner. The reset bumps the scope's stamp
     * generation, so the fresh chat snapshot — which may land before or after
     * this frame — is a rebind in [applyChatProjection], which drops the
     * paged rows and re-seeds the paging state and cursor.
     */
    internal fun handleResetNotice(msg: ResetNoticeMsg) {
        val mySessionId = transport?.sessionId
        if (mySessionId != null && msg.requester_session_id == mySessionId) {
            return
        }

        val flash = ResetNoticeFlash(
            conversationId = msg.conversation_id,
            timestamp = msg.timestamp,
        )
        _resetNoticeByScope.value = _resetNoticeByScope.value + (msg.scope to flash)
        resetNoticeClearJobs.remove(msg.scope)?.cancel()
        resetNoticeClearJobs[msg.scope] = viewModelScope.launch {
            delay(RESET_NOTICE_FLASH_MS)
            _resetNoticeByScope.value = _resetNoticeByScope.value - msg.scope
            resetNoticeClearJobs.remove(msg.scope)
        }
    }

    private fun handleUiActionEscalated(msg: UiActionEscalated) {
        val appList = _apps.value
        val activeApp = appList.getOrNull(_activeAppIndex.value) ?: return
        val activeScope = if (activeApp.appId == "home") "home" else "app:${activeApp.appId}"
        if (msg.scope != activeScope) return
        focusChatForEscalation(msg.scope)
    }

    /**
     * Open the chat for [scope] and light the thinking indicator for the
     * escalation lag. Two frames say a tap escalated — `UiActionEscalated`
     * (carries the scope) and `UiActionResult.status = ESCALATED` (carries only
     * the command id) — so both route here and this is idempotent.
     */
    private fun focusChatForEscalation(scope: String) {
        viewModelScope.launch {
            _openChatForScope.emit(scope)
        }
        // Show thinking indicator immediately; chat-log derivation clears it on assistant arrival.
        // 30s safety fallback in case no chat frame arrives (server error mid-flight).
        _thinkingScopes.update { it + scope }
        thinkingScopeTimers[scope]?.cancel()
        thinkingScopeTimers[scope] = viewModelScope.launch {
            delay(30_000)
            _thinkingScopes.update { it - scope }
            thinkingScopeTimers.remove(scope)
        }
    }

    /**
     * Outcome of one tap.
     *
     * Every non-OK status was discarded before: a tap that needed inputs, hit a
     * busy agent or failed outright looked identical to one that worked, since
     * the only feedback on this client is the face refresh that follows an OK.
     * There is no missing-inputs modal here (no `$form` capture on Android), so
     * MISSING_INPUTS names the fields in the snackbar and lets the user say it
     * in chat instead.
     */
    internal fun handleUiActionResult(msg: UiActionResult) {
        val pending = pendingTaps.remove(msg.client_command_id)
        when (msg.status) {
            UiActionStatus.UI_ACTION_STATUS_OK,
            UiActionStatus.UI_ACTION_STATUS_UNSPECIFIED,
            -> Unit

            UiActionStatus.UI_ACTION_STATUS_MISSING_INPUTS -> {
                val names = msg.fields.filter { it.isNotBlank() }
                safeLog("AppViewModel", "ui_action ${msg.client_command_id}: missing $names")
                // Nothing ran and no token was spent. The author's own
                // `ask_agent` wording says what the control wants; the field
                // list is the fallback when they wrote none.
                val text = pending?.askAgentText
                    ?: if (names.isEmpty()) {
                        "That needs more information."
                    } else {
                        "That needs ${names.joinToString(", ")}."
                    }
                _transientNotice.tryEmit(
                    if (pending == null) {
                        TransientNotice("$text Ask in chat.")
                    } else {
                        TransientNotice(text, ASK_AGENT_LABEL) { resendTap(pending, ask = true) }
                    },
                )
            }

            UiActionStatus.UI_ACTION_STATUS_BUSY -> {
                val text = "The agent is busy — try that again in a moment."
                _transientNotice.tryEmit(
                    if (pending == null) {
                        TransientNotice(text)
                    } else {
                        TransientNotice(text, RETRY_LABEL) { resendTap(pending, ask = false) }
                    },
                )
            }

            UiActionStatus.UI_ACTION_STATUS_ERROR -> {
                val detail = msg.error?.takeIf { it.isNotBlank() }
                safeLog("AppViewModel", "ui_action ${msg.client_command_id} failed: $detail")
                _transientNotice.tryEmit(TransientNotice(detail ?: "That action failed."))
            }

            UiActionStatus.UI_ACTION_STATUS_ESCALATED -> {
                val activeApp = _apps.value.getOrNull(_activeAppIndex.value) ?: return
                focusChatForEscalation(
                    if (activeApp.appId == "home") "home" else "app:${activeApp.appId}",
                )
            }
        }
    }

    private fun handleNavigate(msg: NavigateMsg) {
        val appList = _apps.value
        val appIndex = appList.indexOfFirst { it.appId == msg.app_id }
        if (appIndex == -1) return

        _activeAppIndex.value = appIndex
        evictInactiveApps(appIndex, NEIGHBOR_WINDOW)

        if (msg.face_id != null) {
            updateApp(msg.app_id) { app ->
                val faceIndex = app.faces.indexOfFirst { it.faceId == msg.face_id }
                if (faceIndex != -1) app.copy(activeFaceIndex = faceIndex) else app
            }
        }
    }

    /**
     * Handle an incoming structured error frame from the transport.
     *
     * Always surfaces the message to the user via [_transientNotice] (collected
     * by MainActivity into a SnackbarHost) — silent failure is a contract
     * violation per shared/protocol/FORM_SCOPE.md. Specific error codes also
     * reset voice mid-flight, and an error naming a `client_msg_id` ends that
     * send's bubble ([failSend]). An error naming no input may be the answer
     * to a `fetch_older` (a rate limit, a scope this device may not read), so
     * it ends any in-flight page request.
     */
    private fun handleTransportError(err: ErrorMessage) {
        _lastError.value = err
        if (err.code == ProtocolErrorCode.PROTOCOL_ERROR_CODE_RATE_LIMITED ||
            err.code == ProtocolErrorCode.PROTOCOL_ERROR_CODE_SESSION_BUSY ||
            err.code == ProtocolErrorCode.PROTOCOL_ERROR_CODE_AUDIO_OVERFLOW
        ) {
            val voice = _voiceState.value.state
            if (voice == VoiceStateValue.VOICE_STATE_VALUE_THINKING ||
                voice == VoiceStateValue.VOICE_STATE_VALUE_LISTENING
            ) {
                _voiceState.value = idleVoiceState()
            }
        }
        val clientMsgId = err.client_msg_id?.takeIf { it.isNotEmpty() }
        if (clientMsgId != null) failSend(clientMsgId) else abandonLoadOlder()
        val notice = if (err.code == ProtocolErrorCode.PROTOCOL_ERROR_CODE_STALE_CONVERSATION) {
            "Queued message dropped — conversation advanced while offline."
        } else {
            err.message?.takeIf { it.isNotBlank() } ?: "Server error"
        }
        _transientNotice.tryEmit(TransientNotice(notice))
    }

    /**
     * End the send a refusal names (stale conversation, empty text, unsupported
     * image, text-only model, rate limit): its bubble becomes the same local
     * "unsent — tap to retry" a TTL expiry leaves. Nothing is re-queued — the
     * offline queue let go of the item when it was replayed.
     */
    private fun failSend(clientMsgId: String) {
        cancelOptimisticTtl(clientMsgId)
        for ((appId, log) in _chatMessagesByApp.value) {
            val idx = log.indexOfFirst {
                it.client_msg_id == clientMsgId && it.role == com.moumantai.protocol.v1.ChatRole.CHAT_ROLE_USER
            }
            if (idx < 0) continue
            val rebuilt = log.toMutableList().also { it[idx] = log[idx].copy(status = UNSENT_STATUS) }
            _chatMessagesByApp.value = _chatMessagesByApp.value + (appId to rebuilt)
            refreshThinkingForScope(appIdToScope(appId))
            return
        }
    }

    /**
     * Replay queued offline user messages FIFO. Called on reconnect.
     */
    private fun flushOfflineQueue() {
        val q = offlineQueue ?: return
        val t = transport ?: return
        q.drain { item ->
            try {
                val text = item.text ?: return@drain true
                // Re-attach staged image if the blob still exists; degrades to text-only if missing.
                val imageBytes = item.imageBlobPath?.let { q.readImageBlob(item) }
                t.sendChatInput(
                    scope = item.scope,
                    text = text,
                    clientMsgId = item.clientMsgId,
                    imageBytes = imageBytes,
                    imageMimeType = if (imageBytes != null) item.imageMimeType else null,
                    originConversationId = item.originConversationId,
                )
                true
            } catch (_: Throwable) {
                false
            }
        }
    }

    /**
     * Map a wire scope (e.g. "app:weather", "home") to its app ID.
     */
    private fun scopeToAppId(scope: String): String {
        if (scope.startsWith("app:")) return scope.removePrefix("app:")
        return "home"
    }

    /** Inverse of [scopeToAppId]. */
    private fun appIdToScope(appId: String): String = if (appId == "home") "home" else "app:$appId"

    /**
     * Helper to update a specific app in the immutable list by appId.
     */
    private inline fun updateApp(appId: String, transform: (AppState) -> AppState) {
        val current = _apps.value
        val index = current.indexOfFirst { it.appId == appId }
        if (index == -1) return
        val updated = current.toMutableList()
        updated[index] = transform(current[index])
        _apps.value = updated
    }

    /**
     * Publish [log] as [appId]'s chat, dropping the oldest rows beyond
     * [CHAT_LOG_CAP], and keep [seqByApp] to the server rows it still holds,
     * so the load-older cursor follows a trim instead of leaving a gap.
     */
    private fun setChatLog(appId: String, log: List<ChatMessage>, seqs: Map<String, Long>) {
        val bounded = log.takeLast(CHAT_LOG_CAP)
        _chatMessagesByApp.value = _chatMessagesByApp.value + (appId to bounded)
        seqByApp[appId] = bounded.mapNotNull { m -> seqs[m.id]?.let { m.id to it } }.toMap()
    }

    /**
     * Append a chat message and enforce the per-app log cap.
     */
    private fun appendChatMessage(appId: String, msg: ChatMessage) {
        setChatLog(appId, _chatMessagesByApp.value[appId].orEmpty() + msg, seqByApp[appId].orEmpty())
    }

    /**
     * Retry a locally-unsent user bubble.
     */
    fun retryChatMessage(scope: String, clientMsgId: String) {
        if (_connectionState.value != MoumantaiTransport.ConnectionState.CONNECTED) return
        val appId = scopeToAppId(scope)
        val current = _chatMessagesByApp.value[appId].orEmpty()
        val idx = current.indexOfFirst {
            it.role == com.moumantai.protocol.v1.ChatRole.CHAT_ROLE_USER && it.client_msg_id == clientMsgId
        }
        if (idx < 0) return
        val msg = current[idx]
        if (msg.status != UNSENT_STATUS) return

        val reborn = msg.copy(status = TurnStatus.TURN_STATUS_PENDING)
        val rebuilt = current.toMutableList().also { it[idx] = reborn }
        _chatMessagesByApp.value = _chatMessagesByApp.value + (appId to rebuilt)
        refreshThinkingForScope(scope)

        // Re-attach image bytes if still in RAM; use originalText (the pending entry
        // holds the real caption, not the "[image]" placeholder).
        val pending = pendingImageByMsgId[clientMsgId]
        val retryText = pending?.originalText ?: msg.text
        transport?.sendChatInput(
            scope,
            retryText,
            clientMsgId,
            pending?.bytes,
            pending?.mimeType ?: "image/jpeg",
        )
        scheduleOptimisticTtl(appId, scope, clientMsgId)
    }

    /**
     * Start a 15s TTL timer; flips the bubble to [UNSENT_STATUS] if the server
     * never echoes or transitions it past `pending`.
     */
    private fun scheduleOptimisticTtl(appId: String, scope: String, clientMsgId: String) {
        optimisticTtlJobs.remove(clientMsgId)?.cancel()
        optimisticTtlJobs[clientMsgId] = viewModelScope.launch {
            delay(OPTIMISTIC_TTL_MS)
            val current = _chatMessagesByApp.value[appId].orEmpty()
            val idx = current.indexOfFirst {
                it.client_msg_id == clientMsgId && it.role == com.moumantai.protocol.v1.ChatRole.CHAT_ROLE_USER
            }
            if (idx < 0) return@launch
            val msg = current[idx]
            if (msg.status != TurnStatus.TURN_STATUS_PENDING) return@launch

            val patched = msg.copy(status = UNSENT_STATUS)
            val rebuilt = current.toMutableList().also { it[idx] = patched }
            _chatMessagesByApp.value = _chatMessagesByApp.value + (appId to rebuilt)
            refreshThinkingForScope(scope)
            optimisticTtlJobs.remove(clientMsgId)
        }
    }

    private fun cancelOptimisticTtl(clientMsgId: String?) {
        if (clientMsgId == null) return
        optimisticTtlJobs.remove(clientMsgId)?.cancel()
    }

    /**
     * Single source of truth for the per-scope "thinking" flag.
     */
    private fun refreshThinkingForScope(
        scope: String,
        serverTurnStatus: TurnStatus? = null,
    ) {
        // The projection's `turn_status` is authoritative when the host said
        // anything about the scope: it is the agent's state, not an echo of a
        // request THIS device sent, which is what makes a second device render
        // "thinking" for a prompt someone else typed. UNSPECIFIED means the
        // host had no opinion, so fall through to the chat-log derivation.
        if (serverTurnStatus != null && serverTurnStatus != TurnStatus.TURN_STATUS_UNSPECIFIED) {
            val thinking = serverTurnStatus == TurnStatus.TURN_STATUS_PENDING ||
                serverTurnStatus == TurnStatus.TURN_STATUS_RUNNING
            _thinkingScopes.update { if (thinking) it + scope else it - scope }
            thinkingScopeTimers.remove(scope)?.cancel()
            return
        }
        val appId = scopeToAppId(scope)
        val log = _chatMessagesByApp.value[appId].orEmpty()
        val lastUserIdx = log.indexOfLast { it.role == com.moumantai.protocol.v1.ChatRole.CHAT_ROLE_USER }
        val liveTurn = lastUserIdx >= 0 &&
            (
                log[lastUserIdx].status == TurnStatus.TURN_STATUS_PENDING ||
                    log[lastUserIdx].status == TurnStatus.TURN_STATUS_RUNNING
                ) &&
            log.drop(lastUserIdx + 1).none {
                it.role == com.moumantai.protocol.v1.ChatRole.CHAT_ROLE_ASSISTANT
            }
        _thinkingScopes.update {
            if (liveTurn) it + scope else it - scope
        }
        // Cancel any escalation safety timer — chat-log derivation is now the authority.
        thinkingScopeTimers.remove(scope)?.cancel()
    }

    /**
     * Drop face components/data for apps outside the proximity window.
     */
    private fun evictInactiveApps(activeIndex: Int, window: Int) {
        val current = _apps.value
        if (current.isEmpty()) return
        var changed = false
        val rebuilt = current.mapIndexed { i, app ->
            val distance = kotlin.math.abs(i - activeIndex)
            if (distance <= window || app.faces.isEmpty()) {
                app
            } else {
                val hadContent = app.faces.any { it.components.isNotEmpty() || it.data.isNotEmpty() }
                if (!hadContent) {
                    app
                } else {
                    changed = true
                    app.copy(
                        faces = app.faces.map { f ->
                            f.copy(components = emptyMap(), data = emptyMap())
                        },
                    )
                }
            }
        }
        if (changed) _apps.value = rebuilt
    }

    /**
     * One tap the client is still waiting on, kept so `missing_inputs` and
     * `busy` can re-send exactly the same action under a fresh command id.
     */
    internal data class PendingTap(
        /** Component id of the tapped control — the tap identity on the wire. */
        val actionId: String,
        val inputs: Map<String, Any?>?,
        val faceId: String,
        /** App the tap was made in; [canResendTap] refuses once it is no longer active. */
        val appId: String,
        /** Build the tapped screen was rendered from; null when the face has no stamp yet. */
        val appBuild: Long?,
        /** The control's own `ask_agent` text, when the author wrote one. */
        val askAgentText: String?,
    )

    companion object {
        /** Proximity cache radius: keep face content for apps within this many slots of active. */
        private const val NEIGHBOR_WINDOW = 1

        /**
         * How many outstanding taps to remember. A tap resolves in one round
         * trip; this only bounds the map if a server never answers.
         */
        private const val PENDING_TAP_LIMIT = 32

        /** Snackbar button that hands a `missing_inputs` tap to the agent. */
        private const val ASK_AGENT_LABEL = "Ask agent"

        /** Snackbar button that re-sends a tap the agent was too busy to take. */
        private const val RETRY_LABEL = "Retry"

        /** Snackbar for a tap made while disconnected: the PWA's wording. */
        private const val OFFLINE_TAP_NOTICE = "You're offline — action couldn't be sent. Retry once reconnected."

        /**
         * Max chat rows retained per app: the host's 50-row window plus nine
         * 50-row "load older" pages. Rows are text, so a scrolled-back app
         * stays well under a megabyte; one that never pages holds ~50.
         */
        internal const val CHAT_LOG_CAP = 500

        /** Id prefix of an optimistic bubble this device created; no server row has it. */
        private const val LOCAL_ID_PREFIX = "local-"

        /**
         * How many unsent images to hold for [retryChatMessage]. A JPEG is a
         * few hundred KB; this bounds what never-retried sends keep in RAM.
         */
        internal const val PENDING_IMAGE_LIMIT = 4

        /** How long to wait for a server echo before flipping an optimistic bubble to `unsent`. */
        internal const val OPTIMISTIC_TTL_MS = 15_000L

        /** How long a "reset from another device" banner stays on screen. */
        internal const val RESET_NOTICE_FLASH_MS = 4_000L

        /**
         * Client-only "gave up waiting" sentinel. Uses `UNSPECIFIED` so it's
         * never confused with any server-emitted status.
         */
        @JvmField
        internal val UNSENT_STATUS: TurnStatus = TurnStatus.TURN_STATUS_UNSPECIFIED

        private fun idleVoiceState(): VoiceState = VoiceState(state = VoiceStateValue.VOICE_STATE_VALUE_IDLE)
    }
}

/**
 * One-shot flash marker surfaced by [AppViewModel.resetNoticeByScope] when a
 * sibling device issued `/reset`.
 */
data class ResetNoticeFlash(
    val conversationId: String,
    val timestamp: String,
)
