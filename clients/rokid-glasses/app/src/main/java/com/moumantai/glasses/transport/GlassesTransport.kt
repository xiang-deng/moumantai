package com.moumantai.glasses.transport

import android.util.Log
import com.moumantai.protocol.v1.AppListMsg
import com.moumantai.protocol.v1.ChatInput
import com.moumantai.protocol.v1.ClientHello
import com.moumantai.protocol.v1.ClientMessage
import com.moumantai.protocol.v1.CloseCode
import com.moumantai.protocol.v1.DeviceClass
import com.moumantai.protocol.v1.DeviceProfile
import com.moumantai.protocol.v1.DeviceShape
import com.moumantai.protocol.v1.ErrorMessage
import com.moumantai.protocol.v1.FaceListMsg
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.InvokeActionMsg
import com.moumantai.protocol.v1.ServerHello
import com.moumantai.protocol.v1.ServerMessage
import com.moumantai.protocol.v1.UiActionResult
import com.moumantai.protocol.v1.ViewingMsg
import com.moumantai.transport.BinaryFrame
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Swappable transport seam for Rokid Glasses.
 *
 * Phase 1 uses [WebSocketGlassesTransport] directly over Wi-Fi (`moumantai.v1.proto`).
 * Phase 2 can swap in a `CXR-S <-> CXR-M` Bluetooth relay without touching
 * ViewModel, UI, input, or hardware probe code.
 */
interface GlassesTransport {

    enum class ConnectionState {
        DISCONNECTED,
        CONNECTING,
        CONNECTED,
    }

    var onConnectionState: ((ConnectionState) -> Unit)?
    var onPairingRequired: ((code: String) -> Unit)?
    var onServerHello: ((ServerHello) -> Unit)?
    var onAppList: ((AppListMsg) -> Unit)?
    var onFaceList: ((FaceListMsg) -> Unit)?
    var onFaceUpdate: ((FaceUpdateMsg) -> Unit)?
    var onUiActionResult: ((UiActionResult) -> Unit)?
    var onError: ((ErrorMessage) -> Unit)?

    val sessionId: String?

    fun connect(
        serverUrl: String,
        deviceId: String,
        widthDp: Int = 320,
        heightDp: Int = 426,
    )

    fun disconnect()

    fun sendViewing(scope: String)

    fun sendInvokeAction(
        actionId: String,
        args: Map<String, Any?>?,
        sourceFaceId: String,
        clientCommandId: String,
        appId: String,
        appBuild: Long? = null,
    )

    fun sendChatInput(
        scope: String,
        text: String,
        imageData: ByteArray? = null,
        imageMimeType: String? = null,
        clientMsgId: String = UUID.randomUUID().toString(),
    )

    fun sendAudioChunk(
        scope: String,
        pcm16: ByteArray,
        sampleRate: Int,
        isFinal: Boolean,
        clientMsgId: String? = null,
    )
}

/**
 * Direct OkHttp WebSocket transport for Moumantai v1 binary protobuf protocol.
 *
 * Battery discipline: callers invoke [disconnect] on Activity `onStop()` so no
 * background Wi-Fi pings or reconnect loops run while the glasses display is off.
 */
class WebSocketGlassesTransport : GlassesTransport {

    companion object {
        private const val TAG = "GlassesTransport"
        const val PROTO_SUBPROTOCOL = "moumantai.v1.proto"
        private const val PAIRING_RETRY_MS = 4_000L
        private const val INITIAL_BACKOFF_MS = 1_500L
        private const val MAX_BACKOFF_MS = 20_000L

        fun pairingCode(deviceId: String): String = deviceId.takeLast(4).uppercase()
    }

    private data class Params(
        val serverUrl: String,
        val deviceId: String,
        val widthDp: Int,
        val heightDp: Int,
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val client = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(35, TimeUnit.SECONDS)
        .pingInterval(15, TimeUnit.SECONDS)
        .build()

    @Volatile private var ws: WebSocket? = null

    @Volatile private var shouldReconnect = false

    @Volatile private var pairingPending = false

    @Volatile private var lastParams: Params? = null

    @Volatile private var currentSessionId: String? = null

    @Volatile private var lastSentScope: String? = null

    private var reconnectJob: Job? = null
    private var reconnectAttempt = 0

    override var onConnectionState: ((GlassesTransport.ConnectionState) -> Unit)? = null
    override var onPairingRequired: ((code: String) -> Unit)? = null
    override var onServerHello: ((ServerHello) -> Unit)? = null
    override var onAppList: ((AppListMsg) -> Unit)? = null
    override var onFaceList: ((FaceListMsg) -> Unit)? = null
    override var onFaceUpdate: ((FaceUpdateMsg) -> Unit)? = null
    override var onUiActionResult: ((UiActionResult) -> Unit)? = null
    override var onError: ((ErrorMessage) -> Unit)? = null

    override val sessionId: String?
        get() = currentSessionId

    override fun connect(
        serverUrl: String,
        deviceId: String,
        widthDp: Int,
        heightDp: Int,
    ) {
        val params = Params(serverUrl.trim(), deviceId, widthDp, heightDp)
        disconnectInternal(keepParams = false)
        lastParams = params
        shouldReconnect = true
        reconnectAttempt = 0
        openSocket(params)
    }

    override fun disconnect() {
        shouldReconnect = false
        pairingPending = false
        disconnectInternal(keepParams = false)
        onConnectionState?.invoke(GlassesTransport.ConnectionState.DISCONNECTED)
    }

    override fun sendViewing(scope: String) {
        if (lastSentScope == scope) return
        lastSentScope = scope
        sendEnvelope(ClientMessage(viewing = ViewingMsg(scope = scope)))
    }

    override fun sendInvokeAction(
        actionId: String,
        args: Map<String, Any?>?,
        sourceFaceId: String,
        clientCommandId: String,
        appId: String,
        appBuild: Long?,
    ) {
        sendEnvelope(
            ClientMessage(
                invoke_action = InvokeActionMsg(
                    face_id = sourceFaceId,
                    action_id = actionId,
                    client_command_id = clientCommandId,
                    inputs = structInputs(args),
                    app_id = appId,
                    app_build = appBuild,
                ),
            ),
        )
    }

    override fun sendChatInput(
        scope: String,
        text: String,
        imageData: ByteArray?,
        imageMimeType: String?,
        clientMsgId: String,
    ) {
        sendEnvelope(
            ClientMessage(
                chat_input = ChatInput(
                    scope = scope,
                    text = text,
                    client_msg_id = clientMsgId,
                    image_data = imageData?.toByteString(),
                    image_mime_type = imageMimeType,
                ),
            ),
        )
    }

    override fun sendAudioChunk(
        scope: String,
        pcm16: ByteArray,
        sampleRate: Int,
        isFinal: Boolean,
        clientMsgId: String?,
    ) {
        val framed = BinaryFrame.encodeAudio(
            scope = scope,
            audioData = pcm16,
            format = "pcm16",
            sampleRate = sampleRate,
            isFinal = isFinal,
            clientMsgId = clientMsgId,
        )
        ws?.send(framed.toByteString())
    }

    private fun structInputs(args: Map<String, Any?>?): Map<String, *>? {
        if (args.isNullOrEmpty()) return null
        return args.mapValues { (_, v) -> structValue(v) }
    }

    private fun structValue(v: Any?): Any? = when (v) {
        null, is String, is Boolean -> v
        is Number -> v.toDouble()
        is List<*> -> v.map { structValue(it) }
        is Map<*, *> -> v.entries.associate { (k, value) -> k.toString() to structValue(value) }
        else -> v.toString()
    }

    private fun disconnectInternal(keepParams: Boolean) {
        reconnectJob?.cancel()
        reconnectJob = null
        ws?.close(1000, "client disconnect")
        ws = null
        currentSessionId = null
        lastSentScope = null
        if (!keepParams) lastParams = null
    }

    private fun openSocket(params: Params) {
        if (!shouldReconnect) return
        onConnectionState?.invoke(GlassesTransport.ConnectionState.CONNECTING)
        val request = try {
            Request.Builder()
                .url(params.serverUrl)
                .header("Sec-WebSocket-Protocol", PROTO_SUBPROTOCOL)
                .build()
        } catch (e: IllegalArgumentException) {
            Log.e(TAG, "Invalid server URL: ${params.serverUrl}", e)
            onConnectionState?.invoke(GlassesTransport.ConnectionState.DISCONNECTED)
            return
        }

        ws = client.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(
                    webSocket: WebSocket,
                    response: Response,
                ) {
                    if (webSocket !== ws) return
                    reconnectAttempt = 0
                    lastSentScope = null
                    Log.i(TAG, "WS open -> sending ClientHello(DEVICE_CLASS_GLASS)")
                    val hello = ClientHello(
                        device_class = DeviceClass.DEVICE_CLASS_GLASS,
                        device_profile = DeviceProfile(
                            width = params.widthDp,
                            height = params.heightDp,
                            shape = DeviceShape.DEVICE_SHAPE_RECT,
                        ),
                        device_id = params.deviceId,
                    )
                    sendEnvelope(ClientMessage(hello = hello))
                }

                override fun onMessage(
                    webSocket: WebSocket,
                    bytes: ByteString,
                ) {
                    if (webSocket !== ws) return
                    handleBinaryMessage(bytes.toByteArray())
                }

                override fun onClosing(
                    webSocket: WebSocket,
                    code: Int,
                    reason: String,
                ) {
                    webSocket.close(code, reason)
                }

                override fun onClosed(
                    webSocket: WebSocket,
                    code: Int,
                    reason: String,
                ) {
                    if (webSocket !== ws) return
                    ws = null
                    currentSessionId = null
                    if (code == CloseCode.CLOSE_CODE_PAIRING_REQUIRED.value) {
                        pairingPending = true
                        val codeStr = pairingCode(params.deviceId)
                        Log.i(TAG, "Pairing required; code=$codeStr")
                        onPairingRequired?.invoke(codeStr)
                        scheduleReconnect(PAIRING_RETRY_MS)
                    } else {
                        onConnectionState?.invoke(GlassesTransport.ConnectionState.DISCONNECTED)
                        scheduleBackoffReconnect()
                    }
                }

                override fun onFailure(
                    webSocket: WebSocket,
                    t: Throwable,
                    response: Response?,
                ) {
                    if (webSocket !== ws) return
                    ws = null
                    currentSessionId = null
                    Log.w(TAG, "WS failure: ${t.message}")
                    onConnectionState?.invoke(GlassesTransport.ConnectionState.DISCONNECTED)
                    scheduleBackoffReconnect()
                }
            },
        )
    }

    private fun handleBinaryMessage(raw: ByteArray) {
        if (raw.isEmpty()) return
        if (raw[0] == BinaryFrame.Type.AUDIO || raw[0] == BinaryFrame.Type.IMAGE) {
            return
        }
        val msg = try {
            ServerMessage.ADAPTER.decode(raw)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to decode ServerMessage (${raw.size} B): ${e.message}")
            return
        }

        msg.hello_ok?.let { hello ->
            currentSessionId = hello.session_id
            pairingPending = false
            onConnectionState?.invoke(GlassesTransport.ConnectionState.CONNECTED)
            onServerHello?.invoke(hello)
            return
        }
        msg.app_list?.let { onAppList?.invoke(it) }
        msg.face_list?.let { onFaceList?.invoke(it) }
        msg.face_update?.let { onFaceUpdate?.invoke(it) }
        msg.ui_action_result?.let { onUiActionResult?.invoke(it) }
        msg.error?.let { onError?.invoke(it) }
    }

    private fun sendEnvelope(msg: ClientMessage) {
        val bytes = ClientMessage.ADAPTER.encode(msg)
        ws?.send(bytes.toByteString())
    }

    private fun scheduleBackoffReconnect() {
        if (!shouldReconnect) return
        val delayMs = (INITIAL_BACKOFF_MS shl reconnectAttempt.coerceAtMost(4))
            .coerceAtMost(MAX_BACKOFF_MS)
        reconnectAttempt++
        scheduleReconnect(delayMs)
    }

    private fun scheduleReconnect(delayMs: Long) {
        if (!shouldReconnect) return
        val params = lastParams ?: return
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(delayMs)
            if (isActive && shouldReconnect) {
                openSocket(params)
            }
        }
    }
}
