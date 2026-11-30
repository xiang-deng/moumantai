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
 * Records what was sent so a test can assert on the calls rather than on
 * implementation details. Shared by the offline-queue and ViewModel suites —
 * both need the same seam, and duplicating an interface this wide once per
 * test file is how the two drift.
 */
internal class FakeTransport : Transport {
    data class ChatInputCall(
        val scope: String,
        val text: String,
        val clientMsgId: String?,
        val originConversationId: String? = null,
    )

    /** One `sendInvokeAction`, field for field — `actionId` is a COMPONENT id. */
    data class InvokeActionCall(
        val actionId: String,
        val args: Map<String, Any?>?,
        val sourceFaceId: String,
        val clientCommandId: String,
        val appId: String,
        val appBuild: Long?,
        val ask: Boolean?,
    )

    val chatInputs = mutableListOf<ChatInputCall>()
    val invokeActions = mutableListOf<InvokeActionCall>()
    val viewingScopes = mutableListOf<String>()

    /** Scope of every `sendFetchOlder`, in order. */
    val fetchOlders = mutableListOf<String>()

    /** `before_seq` of every `sendFetchOlder`, in order. */
    val fetchOlderCursors = mutableListOf<Long>()

    override fun sendChatInput(
        scope: String,
        text: String,
        clientMsgId: String?,
        originConversationId: String?,
    ) {
        chatInputs += ChatInputCall(scope, text, clientMsgId, originConversationId)
    }

    override fun sendInvokeAction(
        actionId: String,
        args: Map<String, Any?>?,
        sourceFaceId: String,
        clientCommandId: String,
        appId: String,
        appBuild: Long?,
        ask: Boolean?,
    ) {
        invokeActions += InvokeActionCall(
            actionId,
            args,
            sourceFaceId,
            clientCommandId,
            appId,
            appBuild,
            ask,
        )
    }

    override fun sendViewing(scope: String) {
        viewingScopes += scope
    }

    // Unused by the current suites — but the interface requires them.
    override var onChatHistory: ((ChatHistoryMsg) -> Unit)? = null
    override var onResetNotice: ((ResetNoticeMsg) -> Unit)? = null
    override var onVoiceState: ((VoiceState) -> Unit)? = null
    override var onAppList: ((AppListMsg) -> Unit)? = null
    override var onFaceList: ((FaceListMsg) -> Unit)? = null
    override var onFaceUpdate: ((FaceUpdateMsg) -> Unit)? = null
    override var onNavigate: ((NavigateMsg) -> Unit)? = null
    override var onAudioChunk: ((data: ByteArray, isFinal: Boolean, format: String, sampleRate: Int) -> Unit)? = null
    override var onConnectionState: ((Transport.ConnectionState) -> Unit)? = null
    override var onPairingRequired: ((code: String) -> Unit)? = null
    override var onServerHello: ((ServerHello) -> Unit)? = null
    override var onError: ((ErrorMessage) -> Unit)? = null
    override var onUiActionEscalated: ((UiActionEscalated) -> Unit)? = null
    override var onProjectionSnapshot: ((ProjectionSnapshot) -> Unit)? = null
    override var onProjectionDelta: ((ProjectionDelta) -> Unit)? = null
    override var onUiActionResult: ((UiActionResult) -> Unit)? = null
    override var navIntentProvider: (() -> NavIntent)? = null

    override val sessionId: String? = null

    override fun connect(
        deviceClass: String,
        width: Int,
        height: Int,
        deviceId: String,
    ) {}

    override fun disconnect() {}

    override fun setForeground(fg: Boolean) {}

    override fun sendFetchOlder(scope: String, beforeSeq: Long, limit: Int) {
        fetchOlders += scope
        fetchOlderCursors += beforeSeq
    }

    override fun sendProjectionSnapshotRequest(scope: String) {}

    override fun sendResetConversation(scope: String) {}

    override fun sendAudioInput(
        data: ByteArray,
        format: String,
        sampleRate: Int,
        final: Boolean,
        scope: String,
        clientMsgId: String?,
    ) {}

    override fun onHello(hello: ServerHello) {}
}
