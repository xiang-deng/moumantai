package com.moumantai.wear.state

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import com.moumantai.protocol.v1.Action
import com.moumantai.protocol.v1.AppInfo
import com.moumantai.protocol.v1.AppListMsg
import com.moumantai.protocol.v1.ButtonComponent
import com.moumantai.protocol.v1.ChatDelta
import com.moumantai.protocol.v1.ChatHistoryMsg
import com.moumantai.protocol.v1.ChatRole
import com.moumantai.protocol.v1.ChatSnapshot
import com.moumantai.protocol.v1.ChatWindowEntry
import com.moumantai.protocol.v1.ComponentDef
import com.moumantai.protocol.v1.ErrorMessage
import com.moumantai.protocol.v1.FaceInfo
import com.moumantai.protocol.v1.FaceListMsg
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.ProjectionDelta
import com.moumantai.protocol.v1.ProjectionResourceKind
import com.moumantai.protocol.v1.ProjectionSnapshot
import com.moumantai.protocol.v1.ProtocolErrorCode
import com.moumantai.protocol.v1.ResetNoticeMsg
import com.moumantai.protocol.v1.ResourceId
import com.moumantai.protocol.v1.Stamp
import com.moumantai.protocol.v1.TurnStatus
import com.moumantai.protocol.v1.UiActionResult
import com.moumantai.protocol.v1.UiActionStatus
import com.moumantai.protocol.v1.VoiceStateValue
import com.moumantai.wear.transport.FakeTransport
import com.moumantai.wear.transport.OfflineQueue
import com.moumantai.wear.transport.Transport
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Unit tests for the Wear [AppViewModel]'s tap path: what `sendAction` puts on
 * the wire, what `handleFaceUpdate` retains from the stamp, and how
 * `handleUiActionResult` turns a non-OK answer into something the user can act
 * on. Wire-typed messages are constructed directly — the ViewModel consumes
 * the same types the transport produces.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModelTest {
    @get:Rule val tmp = TemporaryFolder()

    private lateinit var vm: AppViewModel
    private lateinit var transport: FakeTransport
    private val queueScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @Before
    fun setUp() {
        // `displayState` derives on viewModelScope (Dispatchers.Main), so a JVM
        // unit test needs the main dispatcher installed.
        Dispatchers.setMain(UnconfinedTestDispatcher())
        vm = AppViewModel()
        transport = FakeTransport()
        vm.attachTransportForTest(transport)
        vm.setConnectionStateForTest(Transport.ConnectionState.CONNECTED)
    }

    @After
    fun tearDown() {
        queueScope.cancel()
        Dispatchers.resetMain()
    }

    // -----------------------------------------------------------------------
    // sendAction — tap identity
    // -----------------------------------------------------------------------

    @Test
    fun `sendAction sends the component id as action_id, not the tool name`() {
        seedFace(appId = "diet-tracker", faceId = "today")

        vm.sendAction("add-btn", Action(tool = "add_entry"))

        val call = transport.invokeActions.single()
        assertEquals("add-btn", call.actionId)
        // The server's face registry indexes components; the same tool wired to
        // two controls is two taps and only the component id tells them apart.
        assertTrue("the tool name must not be the tap identity", call.actionId != "add_entry")
    }

    @Test
    fun `sendAction still names its face, its app and its resolved inputs`() {
        seedFace(appId = "diet-tracker", faceId = "today", data = mapOf("kcal" to 420.0))

        vm.sendAction(
            "add-btn",
            Action(tool = "add_entry", args = mapOf("kcal" to mapOf("path" to "/kcal"))),
        )

        val call = transport.invokeActions.single()
        assertEquals("today", call.sourceFaceId)
        assertEquals("diet-tracker", call.appId)
        assertEquals(420.0, call.args?.get("kcal"))
        assertTrue("client_command_id must be present", call.clientCommandId.isNotBlank())
        // A plain tap makes no escalation claim — the control's own `ask_agent`
        // is what the server consults when validation fails.
        assertNull(call.ask)
    }

    @Test
    fun `sendAction is a no-op when the action carries no tool`() {
        seedFace(appId = "diet-tracker", faceId = "today")

        vm.sendAction("add-btn", null)
        vm.sendAction("add-btn", Action(tool = ""))

        assertTrue(transport.invokeActions.isEmpty())
    }

    // -----------------------------------------------------------------------
    // handleFaceUpdate — components, data, and the app build
    // -----------------------------------------------------------------------

    @Test
    fun `faceUpdate stores components and data on the target face`() {
        seedFace(appId = "diet-tracker", faceId = "today", data = mapOf("kcal" to 420.0))

        val face = vm.apps.value.single().faces.single()
        assertTrue(face.components.containsKey("add-btn"))
        assertEquals(420.0, face.data["kcal"])
    }

    @Test
    fun `a tap states the app build the face was rendered from`() {
        seedFace(appId = "diet-tracker", faceId = "today", generation = 7L)

        vm.sendAction("add-btn", Action(tool = "add_entry"))

        assertEquals(7L, transport.invokeActions.single().appBuild)
    }

    @Test
    fun `a tap on an unstamped face claims no build at all`() {
        // Absent is NOT the same as claiming 0: the server only checks a client
        // that makes a claim, and a face with no stamp has none to make.
        seedFace(appId = "diet-tracker", faceId = "today", generation = null)

        vm.sendAction("add-btn", Action(tool = "add_entry"))

        assertNull(transport.invokeActions.single().appBuild)
    }

    @Test
    fun `an unstamped faceUpdate keeps the build the face already had`() {
        seedFace(appId = "diet-tracker", faceId = "today", generation = 7L)
        vm.handleFaceUpdate(faceUpdate("diet-tracker", "today", generation = null))

        vm.sendAction("add-btn", Action(tool = "add_entry"))

        assertEquals(7L, transport.invokeActions.single().appBuild)
    }

    // -----------------------------------------------------------------------
    // handleUiActionResult — every non-OK answer reaches the user
    // -----------------------------------------------------------------------

    @Test
    fun `ok says nothing — the face refresh is the acknowledgement`() {
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.sendAction("add-btn", Action(tool = "add_entry"))

        vm.handleUiActionResult(result(UiActionStatus.UI_ACTION_STATUS_OK))

        assertNull(vm.transientNotice.value)
    }

    @Test
    fun `error surfaces the server's own message`() {
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.sendAction("add-btn", Action(tool = "add_entry"))

        vm.handleUiActionResult(
            result(UiActionStatus.UI_ACTION_STATUS_ERROR, error = "the ledger is closed"),
        )

        assertEquals("the ledger is closed", vm.transientNotice.value?.text)
    }

    @Test
    fun `missing_inputs names the fields and offers the agent`() {
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.sendAction("add-btn", Action(tool = "add_entry"))

        vm.handleUiActionResult(
            result(UiActionStatus.UI_ACTION_STATUS_MISSING_INPUTS, fields = listOf("kcal")),
        )

        val notice = vm.transientNotice.value!!
        assertTrue("the missing field should be named; got: ${notice.text}", notice.text.contains("kcal"))
        assertNotNull("a missing-inputs notice must be recoverable", notice.action)
    }

    @Test
    fun `missing_inputs prefers the control's own ask_agent wording`() {
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.sendAction("add-btn", Action(tool = "add_entry", ask_agent = "How many calories?"))

        vm.handleUiActionResult(
            result(UiActionStatus.UI_ACTION_STATUS_MISSING_INPUTS, fields = listOf("kcal")),
        )

        assertEquals("How many calories?", vm.transientNotice.value?.text)
    }

    @Test
    fun `taking the missing_inputs escalation re-sends the same tap with ask`() {
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.sendAction("add-btn", Action(tool = "add_entry"))

        vm.handleUiActionResult(
            result(UiActionStatus.UI_ACTION_STATUS_MISSING_INPUTS, fields = listOf("kcal")),
        )
        vm.transientNotice.value!!.action!!.invoke()

        assertEquals(2, transport.invokeActions.size)
        val resend = transport.invokeActions[1]
        assertEquals("add-btn", resend.actionId)
        assertEquals("today", resend.sourceFaceId)
        assertEquals(true, resend.ask)
        // A fresh command id: the server dedups on it, so a re-send that reused
        // the first one would be swallowed.
        assertTrue(resend.clientCommandId != transport.invokeActions[0].clientCommandId)
    }

    @Test
    fun `busy offers a retry that re-sends without asking the agent`() {
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.sendAction("add-btn", Action(tool = "add_entry"))

        vm.handleUiActionResult(result(UiActionStatus.UI_ACTION_STATUS_BUSY))
        vm.transientNotice.value!!.action!!.invoke()

        assertEquals(2, transport.invokeActions.size)
        assertEquals("add-btn", transport.invokeActions[1].actionId)
        assertNull("a plain retry is not an escalation", transport.invokeActions[1].ask)
    }

    @Test
    fun `a re-send is refused once the user has swiped to another app`() {
        // `InvokeActionMsg` names only the face, so a re-send after a swipe
        // would run the remembered action against the app now on screen.
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.handleAppList(
            AppListMsg(
                apps = listOf(
                    AppInfo(app_id = "diet-tracker", label = "Diet", icon = "restaurant", position = 0),
                    AppInfo(app_id = "budget", label = "Budget", icon = "payments", position = 1),
                ),
            ),
        )
        vm.sendAction("add-btn", Action(tool = "add_entry"))
        vm.handleUiActionResult(result(UiActionStatus.UI_ACTION_STATUS_BUSY))

        vm.switchApp(1)
        vm.transientNotice.value!!.action!!.invoke()

        assertEquals("the tap must not follow the user to another app", 1, transport.invokeActions.size)
        assertTrue(
            "the refusal should say which app to go back to; got: ${vm.transientNotice.value?.text}",
            vm.transientNotice.value!!.text.contains("diet-tracker"),
        )
    }

    @Test
    fun `a result for an unknown command id still reaches the user`() {
        // Nothing to re-send — the notice degrades to informational rather than
        // offering a button that would do nothing.
        vm.handleUiActionResult(result(UiActionStatus.UI_ACTION_STATUS_BUSY))

        val notice = vm.transientNotice.value!!
        assertTrue(notice.text.isNotBlank())
        assertNull(notice.action)
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    /** Seed one app with one face carrying a single tappable button. */
    // -----------------------------------------------------------------------
    // Conversation identity — from the chat snapshot to the offline replay
    // -----------------------------------------------------------------------

    @Test
    fun `a message queued offline claims the conversation the chat snapshot named`() {
        val queue = attachQueue()
        vm.handleProjectionSnapshotForTest(chatSnapshot(conversationId = "conv-A"))
        assertEquals("conv-A", vm.conversationIdByScope.value["home"])

        vm.setConnectionStateForTest(Transport.ConnectionState.DISCONNECTED)
        vm.sendChatInput("home", "typed while offline")
        awaitQueued(queue, 1)
        runBlocking { queue.flushOnConnect(transport) }

        val replay = transport.chatInputs.single()
        assertEquals("typed while offline", replay.text)
        assertEquals("conv-A", replay.originConversationId)
    }

    @Test
    fun `a message queued before a reset is refused on replay and ends unsent, not silently dropped`() {
        val queue = attachQueue()
        vm.handleProjectionSnapshotForTest(chatSnapshot(conversationId = "conv-A"))
        vm.setConnectionStateForTest(Transport.ConnectionState.DISCONNECTED)
        vm.sendChatInput("home", "typed before the reset")
        awaitQueued(queue, 1)

        // Another device reset the scope meanwhile: a new generation, a new conversation.
        vm.handleProjectionSnapshotForTest(chatSnapshot(conversationId = "conv-B", generation = 3L))
        // Queued behind anything the snapshot started on the queue.
        vm.sendChatInput("home", "typed after the reset")
        awaitQueued(queue, 2)

        runBlocking { queue.flushOnConnect(transport) }
        val stale = transport.chatInputs.first()
        assertEquals("conv-A", stale.originConversationId)
        vm.setConnectionStateForTest(Transport.ConnectionState.CONNECTED)
        vm.handleTransportErrorForTest(
            ErrorMessage(
                code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_STALE_CONVERSATION,
                message = "the conversation moved on while this message was queued",
                client_msg_id = stale.clientMsgId,
            ),
        )

        val bubble = vm.chatMessagesByApp.value["home"]!!.single { it.client_msg_id == stale.clientMsgId }
        assertEquals("typed before the reset", bubble.text)
        assertEquals("the bubble offers a retry", AppViewModel.UNSENT_STATUS, bubble.status)
    }

    // -----------------------------------------------------------------------
    // A typed send and the voice state
    // -----------------------------------------------------------------------

    @Test
    fun `a typed send leaves the voice state idle and shows as the scope thinking`() {
        vm.sendChatInput("home", "hi")

        // Only the voice relay emits `voice_state`; nothing would lower a
        // THINKING a text send raised, and the mic refuses unless IDLE.
        assertEquals(VoiceStateValue.VOICE_STATE_VALUE_IDLE, vm.voiceState.value.state)
        assertTrue("home" in vm.thinkingScopes.value)

        vm.handleProjectionSnapshotForTest(
            chatSnapshot(conversationId = "conv-A", turnStatus = TurnStatus.TURN_STATUS_COMPLETED),
        )
        assertTrue("the turn's end clears it", vm.thinkingScopes.value.isEmpty())
    }

    @Test
    fun `a tap made offline is not queued, never replays, and tells the user`() {
        // Like the PWA: a tap names the build and the screen it was made on,
        // and a replay after an outage would run against whatever is there now.
        val queue = attachQueue()
        seedFace(appId = "diet-tracker", faceId = "today")
        vm.setConnectionStateForTest(Transport.ConnectionState.DISCONNECTED)

        vm.sendAction("add-btn", Action(tool = "add_entry"))
        assertTrue(
            "the user should be told the tap did not go; got: ${vm.transientNotice.value?.text}",
            vm.transientNotice.value?.text.orEmpty().contains("offline"),
        )
        // A message typed next is queued behind anything the tap queued.
        vm.sendChatInput("app:diet-tracker", "typed while offline")
        awaitQueued(queue, 1)
        assertEquals("a tap must not be queued", listOf("text"), runBlocking { queue.peek() }.map { it.kind })

        vm.setConnectionStateForTest(Transport.ConnectionState.CONNECTED)
        runBlocking { queue.flushOnConnect(transport) }
        assertTrue("nothing replays on reconnect", transport.invokeActions.isEmpty())
        assertEquals(1, transport.chatInputs.size)
    }

    // -----------------------------------------------------------------------
    // Paged history — kept across window updates, dropped on a rebind
    // -----------------------------------------------------------------------

    @Test
    fun `loaded older pages survive the next window and go on a rebind`() {
        vm.handleProjectionSnapshotForTest(chatSnapshot(conversationId = "conv-A", entries = rows(100L..149L)))
        // Two pages back: a window plus two pages is more than one window's worth.
        for (page in listOf(50L..99L, 0L..49L)) {
            vm.loadOlderChat("home")
            vm.handleChatHistoryForTest(
                ChatHistoryMsg(scope = "home", conversation_id = "conv-A", entries = rows(page), has_more = true),
            )
        }
        assertEquals(listOf(100L, 50L), transport.fetchOlderCursors)
        assertEquals((0L..149L).map { "m$it" }, vm.chatMessagesByApp.value["home"]!!.map { it.id })

        // The window moves on by one row. Everything older than it stays,
        // including the row that just slid out of it.
        vm.handleProjectionDeltaForTest(
            ProjectionDelta(
                stamp = Stamp(epoch = 7L, generation = 2L, revision = 1L),
                resource = ResourceId(kind = ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT, scope = "home"),
                chat = ChatDelta(entries = rows(101L..150L)),
            ),
        )
        assertEquals((0L..150L).map { "m$it" }, vm.chatMessagesByApp.value["home"]!!.map { it.id })
        assertEquals(0L, vm.minSeqForTest("home"))

        // A reset rebinds the scope: the pages belong to another log.
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(conversationId = "conv-B", generation = 3L, entries = listOf(entry("divider-3", 151L, ChatRole.CHAT_ROLE_SYSTEM))),
        )
        assertEquals(listOf("divider-3"), vm.chatMessagesByApp.value["home"]!!.map { it.id })
        assertEquals(151L, vm.minSeqForTest("home"))
    }

    @Test
    fun `a page that would overflow the log keeps its newest rows and ends paging`() {
        val held = AppViewModel.CHAT_LOG_CAP - 10
        vm.handleProjectionSnapshotForTest(chatSnapshot(conversationId = "conv-A", entries = rows(1000L until 1000L + held)))

        vm.loadOlderChat("home")
        vm.handleChatHistoryForTest(
            ChatHistoryMsg(scope = "home", conversation_id = "conv-A", entries = rows(950L..999L), has_more = true),
        )

        val log = vm.chatMessagesByApp.value["home"]!!
        assertEquals(AppViewModel.CHAT_LOG_CAP, log.size)
        // The rows adjacent to what was held, so the log has no gap...
        assertEquals("m990", log.first().id)
        assertEquals(990L, vm.minSeqForTest("home"))
        // ...and no further page it would have to drop again.
        assertEquals(AppViewModel.LoadOlderState.EXHAUSTED, vm.loadOlder.value["home"]?.state)
    }

    // -----------------------------------------------------------------------
    // Load older — never stuck in LOADING
    // -----------------------------------------------------------------------

    @Test
    fun `a page request in flight when the socket drops is given up`() {
        vm.wireTransportCallbacksForTest(transport)
        vm.loadOlderChat("home")
        assertEquals(AppViewModel.LoadOlderState.LOADING, vm.loadOlder.value["home"]?.state)

        transport.onConnectionState!!.invoke(Transport.ConnectionState.DISCONNECTED)

        assertEquals(AppViewModel.LoadOlderState.IDLE, vm.loadOlder.value["home"]?.state)
        assertNull(vm.loadOlder.value["home"]?.inflightGeneration)
    }

    @Test
    fun `load older while disconnected sends nothing and stays idle`() {
        vm.setConnectionStateForTest(Transport.ConnectionState.DISCONNECTED)

        vm.loadOlderChat("home")

        assertTrue(transport.fetchOlders.isEmpty())
        assertTrue(vm.loadOlder.value["home"]?.state != AppViewModel.LoadOlderState.LOADING)
    }

    @Test
    fun `an error naming no send gives up an in-flight page request`() {
        vm.loadOlderChat("home")
        assertEquals(listOf("home"), transport.fetchOlders)

        vm.handleTransportErrorForTest(
            ErrorMessage(code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_RATE_LIMITED, message = "too many fetchs"),
        )

        assertEquals(AppViewModel.LoadOlderState.IDLE, vm.loadOlder.value["home"]?.state)
    }

    // -----------------------------------------------------------------------
    // Fresh and reset chats
    // -----------------------------------------------------------------------

    @Test
    fun `no turn yet on a fresh chat reads as idle`() {
        vm.handleProjectionSnapshotForTest(chatSnapshot(conversationId = "", turnStatus = TurnStatus.TURN_STATUS_UNSPECIFIED))

        assertTrue(vm.thinkingScopes.value.isEmpty())
    }

    @Test
    fun `a reset window replaces the log and its no-turn-yet status reads as idle`() {
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                conversationId = "conv-A",
                entries = listOf(entry("m1", 4L, ChatRole.CHAT_ROLE_USER, clientMsgId = "cmid-other-device")),
                turnStatus = TurnStatus.TURN_STATUS_RUNNING,
            ),
        )
        assertTrue("home" in vm.thinkingScopes.value)

        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                conversationId = "conv-B",
                generation = 3L,
                entries = listOf(entry("divider-3", 5L, ChatRole.CHAT_ROLE_SYSTEM)),
                turnStatus = TurnStatus.TURN_STATUS_UNSPECIFIED,
            ),
        )

        assertEquals(listOf("divider-3"), vm.chatMessagesByApp.value["home"]!!.map { it.id })
        assertTrue(vm.thinkingScopes.value.isEmpty())
    }

    @Test
    fun `a reset notice flashes the banner and leaves the fresh snapshot's paging alone`() {
        // The snapshot of the reset conversation may land before the notice.
        vm.handleProjectionSnapshotForTest(chatSnapshot(conversationId = "conv-B", generation = 3L, hasMore = false))
        assertEquals(AppViewModel.LoadOlderState.EXHAUSTED, vm.loadOlder.value["home"]?.state)

        vm.handleResetNotice(
            ResetNoticeMsg(
                scope = "home",
                conversation_id = "conv-B",
                requester_session_id = "another-device",
                timestamp = "2026-09-27T12:00:00Z",
            ),
        )

        assertEquals("conv-B", vm.resetNoticeByScope.value["home"]?.conversationId)
        assertEquals(AppViewModel.LoadOlderState.EXHAUSTED, vm.loadOlder.value["home"]?.state)
    }

    @Test
    fun `a refusal naming a send ends its pending bubble instead of leaving it thinking`() {
        vm.sendChatInput("home", "hi")
        val cmid = vm.chatMessagesByApp.value["home"]!!
            .single()
            .client_msg_id!!

        vm.handleTransportErrorForTest(
            ErrorMessage(
                code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_STALE_CONVERSATION,
                message = "the conversation moved on while this message was queued",
                client_msg_id = cmid,
            ),
        )

        val bubble = vm.chatMessagesByApp.value["home"]!!.single()
        assertEquals(AppViewModel.UNSENT_STATUS, bubble.status)
        assertTrue(vm.thinkingScopes.value.isEmpty())
        assertEquals(VoiceStateValue.VOICE_STATE_VALUE_IDLE, vm.voiceState.value.state)
    }

    @Test
    fun `a refusal naming no send leaves every bubble alone`() {
        vm.sendChatInput("home", "hi")

        vm.handleTransportErrorForTest(ErrorMessage(message = "something else"))

        assertEquals(
            TurnStatus.TURN_STATUS_PENDING,
            vm.chatMessagesByApp.value["home"]!!
                .single()
                .status,
        )
    }

    private fun attachQueue(): OfflineQueue {
        val prefs = tmp.newFile("offline_queue.preferences_pb")
        val queue = OfflineQueue(
            dataStore = PreferenceDataStoreFactory.create(scope = queueScope) { prefs },
            filesDir = tmp.newFolder("files"),
        )
        val field = AppViewModel::class.java.getDeclaredField("offlineQueue")
        field.isAccessible = true
        field.set(vm, queue)
        return queue
    }

    /** The ViewModel enqueues on its own coroutine; wait for the write to land. */
    private fun awaitQueued(queue: OfflineQueue, count: Int) = runBlocking {
        withTimeout(5_000) {
            while (queue.peek().size != count) delay(10)
        }
    }

    private fun chatSnapshot(
        conversationId: String,
        generation: Long = 2L,
        entries: List<ChatWindowEntry> = emptyList(),
        turnStatus: TurnStatus = TurnStatus.TURN_STATUS_UNSPECIFIED,
        hasMore: Boolean = true,
    ) = ProjectionSnapshot(
        stamp = Stamp(epoch = 7L, generation = generation, revision = 0L),
        resource = ResourceId(kind = ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT, scope = "home"),
        chat = ChatSnapshot(
            entries = entries,
            through_seq = -1L,
            has_more = hasMore,
            turn_status = turnStatus,
            conversation_id = conversationId,
        ),
    )

    private fun rows(seqs: LongRange) = seqs.map { entry("m$it", it, ChatRole.CHAT_ROLE_USER) }

    private fun entry(
        id: String,
        seq: Long,
        role: ChatRole,
        clientMsgId: String? = null,
    ) = ChatWindowEntry(id = id, seq = seq, role = role, text = id, client_msg_id = clientMsgId)

    private fun seedFace(
        appId: String,
        faceId: String,
        data: Map<String, Any?> = emptyMap(),
        generation: Long? = 1L,
    ) {
        vm.handleAppList(
            AppListMsg(apps = listOf(AppInfo(app_id = appId, label = appId, icon = "star", position = 0))),
        )
        vm.handleFaceList(
            FaceListMsg(app_id = appId, faces = listOf(FaceInfo(face_id = faceId, label = faceId, position = 0))),
        )
        vm.handleFaceUpdate(faceUpdate(appId, faceId, data, generation))
    }

    private fun faceUpdate(
        appId: String,
        faceId: String,
        data: Map<String, Any?> = emptyMap(),
        generation: Long? = 1L,
    ) = FaceUpdateMsg(
        scope = "app:$appId",
        app_id = appId,
        face_id = faceId,
        components = listOf(
            ComponentDef(id = "add-btn", button = ButtonComponent()),
        ),
        data_ = data,
        stamp = generation?.let { Stamp(epoch = 1L, generation = it, revision = 0L) },
    )

    private fun result(
        status: UiActionStatus,
        fields: List<String> = emptyList(),
        error: String? = null,
    ) = UiActionResult(
        client_command_id = transport.invokeActions.lastOrNull()?.clientCommandId ?: "unknown-cid",
        status = status,
        fields = fields,
        error = error,
    )
}

private fun AppViewModel.attachTransportForTest(t: Transport) {
    val field = AppViewModel::class.java.getDeclaredField("transport")
    field.isAccessible = true
    field.set(this, t)
}

private fun AppViewModel.setConnectionStateForTest(state: Transport.ConnectionState) {
    val field = AppViewModel::class.java.getDeclaredField("_connectionState")
    field.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val flow = field.get(this) as MutableStateFlow<Transport.ConnectionState>
    flow.value = state
}

private fun AppViewModel.handleProjectionSnapshotForTest(msg: ProjectionSnapshot) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleProjectionSnapshot", ProjectionSnapshot::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.wireTransportCallbacksForTest(t: Transport) {
    val method = AppViewModel::class.java.getDeclaredMethod("wireTransportCallbacks", Transport::class.java)
    method.isAccessible = true
    method.invoke(this, t)
}

private fun AppViewModel.handleProjectionDeltaForTest(msg: ProjectionDelta) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleProjectionDelta", ProjectionDelta::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.handleChatHistoryForTest(msg: ChatHistoryMsg) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleChatHistory", ChatHistoryMsg::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

/** The `before_seq` the next "load older" would send: the oldest seq the log holds. */
private fun AppViewModel.minSeqForTest(appId: String): Long? {
    val field = AppViewModel::class.java.getDeclaredField("seqByApp")
    field.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val map = field.get(this) as Map<String, Map<String, Long>>
    return map[appId]?.values?.minOrNull()
}

private fun AppViewModel.handleTransportErrorForTest(err: ErrorMessage) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleTransportError", ErrorMessage::class.java)
    method.isAccessible = true
    method.invoke(this, err)
}
