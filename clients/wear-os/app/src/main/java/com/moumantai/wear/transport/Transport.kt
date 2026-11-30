package com.moumantai.wear.transport

import com.moumantai.protocol.v1.AppListMsg
import com.moumantai.protocol.v1.ChatHistoryMsg
import com.moumantai.protocol.v1.ErrorMessage
import com.moumantai.protocol.v1.FaceListMsg
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.NavigateMsg
import com.moumantai.protocol.v1.ProjectionDelta
import com.moumantai.protocol.v1.ProjectionSnapshot
import com.moumantai.protocol.v1.ResetNoticeMsg
import com.moumantai.protocol.v1.ServerHello
import com.moumantai.protocol.v1.UiActionEscalated
import com.moumantai.protocol.v1.UiActionResult
import com.moumantai.protocol.v1.VoiceState

/**
 * Common transport interface for the Moumantai wire protocol.
 *
 * Implemented by [MoumantaiTransport] (direct WebSocket). Kept as a single-impl
 * seam so the [AppViewModel][com.moumantai.wear.state.AppViewModel] can swap
 * in test fakes without depending on the concrete transport.
 *
 * All payloads are Wire-typed `com.moumantai.protocol.v1.*` messages — the
 * transport encodes/decodes via Wire's `ProtoAdapter` directly; no
 * intermediate translation layer.
 */
interface Transport {

    // -- Callbacks (set by ViewModel before connect) --------------------------

    /** Older-history page from [sendFetchOlder]; client prepends to cache. */
    var onChatHistory: ((ChatHistoryMsg) -> Unit)?

    /**
     * Disposable notice that a scope's conversation is being reset. Arrives
     * just before the scope's fresh chat snapshot. The ViewModel
     * filters out self-originated notices (requesterSessionId == sessionId)
     * so only *other* devices surface a transient banner.
     */
    var onResetNotice: ((ResetNoticeMsg) -> Unit)?
    var onVoiceState: ((VoiceState) -> Unit)?
    var onAppList: ((AppListMsg) -> Unit)?
    var onFaceList: ((FaceListMsg) -> Unit)?
    var onFaceUpdate: ((FaceUpdateMsg) -> Unit)?
    var onNavigate: ((NavigateMsg) -> Unit)?

    /**
     * Audio chunk callback: payload + final flag + format / sampleRate
     * threaded from the binary frame's typed header.
     */
    var onAudioChunk: ((data: ByteArray, isFinal: Boolean, format: String, sampleRate: Int) -> Unit)?
    var onConnectionState: ((ConnectionState) -> Unit)?

    /**
     * Fired when the server rejects this device with PAIRING_REQUIRED (4008).
     * The argument is the short pairing code to display. The transport keeps
     * retrying; a later CONNECTED means approval landed. Kept separate from
     * [ConnectionState] so that enum stays 3-valued.
     */
    var onPairingRequired: ((code: String) -> Unit)?
    var onServerHello: ((ServerHello) -> Unit)?

    /** Structured error (rate_limited, session_busy, audio_overflow, etc). */
    var onError: ((ErrorMessage) -> Unit)?

    /**
     * Disposable hint that a UI tap escalated to chat because of missing args.
     * Not replayed on reconnect — no seq.
     */
    var onUiActionEscalated: ((UiActionEscalated) -> Unit)?

    var onProjectionSnapshot: ((ProjectionSnapshot) -> Unit)?
    var onProjectionDelta: ((ProjectionDelta) -> Unit)?
    var onUiActionResult: ((UiActionResult) -> Unit)?

    /**
     * Invoked just before sending ClientHello so the caller can attach the
     * current UI nav state (active app/face). Read fresh at every (re)connect
     * so reconnects pick up the app/face the user is on now.
     */
    var navIntentProvider: (() -> NavIntent)?

    /**
     * Currently-bound session id, read by the ViewModel to suppress self-
     * originated broadcasts (e.g. the `resetNotice` frame: siblings flash
     * a banner; the originator does not). Null whenever no session is
     * active.
     */
    val sessionId: String?

    // -- Lifecycle ------------------------------------------------------------

    fun connect(
        deviceClass: String = "watch",
        width: Int = 192,
        height: Int = 192,
        deviceId: String,
    )

    fun disconnect()

    /** App foreground state — gates the pairing-poll battery use (see impl). */
    fun setForeground(fg: Boolean)

    // -- Outbound messages ----------------------------------------------------

    /**
     * Invoke a tool from a face's UI action. Mirrors the agent loop's tool
     * dispatch — same code path on the server, just initiated by user tap.
     *
     * [actionId] is the COMPONENT id, which is what the server's face registry
     * indexes. A tool name still resolves through a transitional fallback, but
     * the same tool wired to two controls is two taps and only the component id
     * tells them apart.
     *
     * `args` is the resolved Struct payload — the dispatcher must substitute
     * any `{path: "..."}` placeholders against face data + itemScope +
     * `/$form/...` before reaching here. `clientCommandId` is the tap's
     * identity; the host's tap ledger dedupes on it.
     *
     * `appId` states which app the tap belongs to, rather than leaving the host
     * to infer it from the scope this socket last reported — a value another
     * actor can move while the tap is in flight.
     *
     * [appBuild] is the `FaceUpdateMsg.stamp` generation the tapped screen was
     * rendered from. Null means "no claim" — distinct from claiming 0, and what
     * a face that has not yet received a stamped update sends.
     *
     * [ask] is set only when the user explicitly chose to hand the tap to the
     * agent; a tap carrying every required input should just run.
     */
    fun sendInvokeAction(
        actionId: String,
        args: Map<String, Any?>?,
        sourceFaceId: String,
        clientCommandId: String,
        appId: String,
        appBuild: Long? = null,
        ask: Boolean? = null,
    )

    fun sendProjectionSnapshotRequest(scope: String)

    /**
     * Send a user text turn. If [clientMsgId] is null a fresh UUID is
     * generated so server-side idempotency dedup works across reconnects.
     */
    fun sendChatInput(
        scope: String,
        text: String,
        clientMsgId: String? = null,
        originConversationId: String? = null,
    )

    /**
     * Request older chat history below `beforeSeq` for `scope`. Server
     * replies via [onChatHistory]. `beforeSeq <= 0` returns the newest page.
     */
    fun sendFetchOlder(scope: String, beforeSeq: Long, limit: Int = 50)

    /**
     * Announce the scope the UI is currently showing. Transports suppress
     * duplicate sends — emitting only when `scope` differs from the last
     * sent value (reset to null on each hello-ok).
     */
    fun sendViewing(scope: String)

    /**
     * Request server-side conversation reset for [scope].
     */
    fun sendResetConversation(scope: String)

    /**
     * Stream an audio chunk to the server. [format] + [sampleRate] are
     * required (no defaults inside the transport — callers thread the
     * device's actual capture parameters).
     */
    fun sendAudioInput(
        data: ByteArray,
        format: String,
        sampleRate: Int,
        final: Boolean,
        scope: String,
        clientMsgId: String? = null,
    )

    // -- Internal hello handling --------------------------------------------

    /**
     * Record the sessionId from the server hello before [onServerHello] fires.
     */
    fun onHello(hello: ServerHello)

    // -- Connection state -----------------------------------------------------

    enum class ConnectionState {
        CONNECTING,
        CONNECTED,
        DISCONNECTED,
    }
}

/**
 * Snapshot of the client's current UI nav state, captured at hello time by the
 * transport so reconnects restore the pre-disconnect face.
 */
data class NavIntent(
    val currentAppId: String? = null,
    val currentFaceId: String? = null,
)
