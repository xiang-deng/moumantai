package com.moumantai.client.state

import com.moumantai.client.transport.MoumantaiTransport
import com.moumantai.client.transport.OfflineQueue
import com.moumantai.protocol.v1.Action
import com.moumantai.protocol.v1.AppInfo
import com.moumantai.protocol.v1.AppListMsg
import com.moumantai.protocol.v1.ButtonComponent
import com.moumantai.protocol.v1.ChatDelta
import com.moumantai.protocol.v1.ChatHistoryMsg
import com.moumantai.protocol.v1.ChatRole
import com.moumantai.protocol.v1.ChatSnapshot
import com.moumantai.protocol.v1.ChatWindowEntry
import com.moumantai.protocol.v1.ClientMessage
import com.moumantai.protocol.v1.ComponentDef
import com.moumantai.protocol.v1.ErrorMessage
import com.moumantai.protocol.v1.FaceInfo
import com.moumantai.protocol.v1.FaceListMsg
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.NavigateMsg
import com.moumantai.protocol.v1.ProjectionDelta
import com.moumantai.protocol.v1.ProjectionResourceKind
import com.moumantai.protocol.v1.ProjectionSnapshot
import com.moumantai.protocol.v1.ProtocolErrorCode
import com.moumantai.protocol.v1.ResetNoticeMsg
import com.moumantai.protocol.v1.ResourceId
import com.moumantai.protocol.v1.ScaffoldComponent
import com.moumantai.protocol.v1.Stamp
import com.moumantai.protocol.v1.TextComponent
import com.moumantai.protocol.v1.TurnStatus
import com.moumantai.protocol.v1.UiActionEscalated
import com.moumantai.protocol.v1.UiActionResult
import com.moumantai.protocol.v1.UiActionStatus
import com.moumantai.protocol.v1.VoiceStateValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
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
 * Unit tests for [AppViewModel]'s message handling and state management.
 *
 * Wire-typed messages are constructed directly; the ViewModel consumes the
 * same Wire-generated types the transport produces.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModelTest {
    @get:Rule val tmp = TemporaryFolder()

    private lateinit var vm: AppViewModel

    @Before
    fun setUp() {
        // AppViewModel launches a derivation on viewModelScope (Dispatchers.Main)
        // for displayState — JVM unit tests need the main dispatcher installed.
        Dispatchers.setMain(UnconfinedTestDispatcher())
        vm = AppViewModel()
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    // -----------------------------------------------------------------------
    // Initial state
    // -----------------------------------------------------------------------

    @Test
    fun `fresh ViewModel has all state-flows in their default form`() {
        assertEquals(MoumantaiTransport.ConnectionState.DISCONNECTED, vm.connectionState.value)
        assertNull(vm.sessionId.value)
        assertTrue(vm.apps.value.isEmpty())
        assertEquals(0, vm.activeAppIndex.value)
        assertEquals(VoiceStateValue.VOICE_STATE_VALUE_IDLE, vm.voiceState.value.state)
        assertTrue(vm.chatMessagesByApp.value.isEmpty())
    }

    // -----------------------------------------------------------------------
    // handleAppList
    // -----------------------------------------------------------------------

    @Test
    fun `appList populates apps sorted by position`() {
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "spend-tracker", label = "Spend", icon = "payments", position = 1),
                    AppInfo(app_id = "home", label = "Home", icon = "home", position = 0),
                ),
            ),
        )

        assertEquals(2, vm.apps.value.size)
        assertEquals("home", vm.apps.value[0].appId)
        assertEquals("spend-tracker", vm.apps.value[1].appId)
    }

    @Test
    fun `appList preserves existing face state`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "app1", label = "App", icon = "star", position = 0))),
        )
        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "app1",
                faces = listOf(FaceInfo(face_id = "f1", label = "Face 1", position = 0)),
            ),
        )
        assertEquals(
            1,
            vm.apps.value[0]
                .faces.size,
        )

        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "app1", label = "App Updated", icon = "star", position = 0))),
        )
        assertEquals("App Updated", vm.apps.value[0].label)
        assertEquals(
            1,
            vm.apps.value[0]
                .faces.size,
        )
        assertEquals(
            "f1",
            vm.apps.value[0]
                .faces[0]
                .faceId,
        )
    }

    @Test
    fun `appList clamps active index when apps shrink`() {
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "a", label = "A", icon = "a", position = 0),
                    AppInfo(app_id = "b", label = "B", icon = "b", position = 1),
                ),
            ),
        )
        vm.switchApp(1)
        assertEquals(1, vm.activeAppIndex.value)

        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "a", label = "A", icon = "a", position = 0))),
        )
        assertEquals(0, vm.activeAppIndex.value)
    }

    // -----------------------------------------------------------------------
    // handleFaceList
    // -----------------------------------------------------------------------

    @Test
    fun `faceList sets faces on target app`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "tracker", label = "T", icon = "t", position = 0))),
        )
        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "tracker",
                faces =
                listOf(
                    FaceInfo(face_id = "summary", label = "Summary", position = 0),
                    FaceInfo(face_id = "history", label = "History", position = 1),
                ),
            ),
        )

        val app = vm.apps.value[0]
        assertEquals(2, app.faces.size)
        assertEquals("summary", app.faces[0].faceId)
        assertEquals("history", app.faces[1].faceId)
    }

    // -----------------------------------------------------------------------
    // handleFaceUpdate
    // -----------------------------------------------------------------------

    @Test
    fun `faceUpdate sets components and data on target face`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "app", label = "App", icon = "a", position = 0))),
        )
        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "app",
                faces = listOf(FaceInfo(face_id = "main", label = "Main", position = 0)),
            ),
        )

        val components =
            listOf(
                ComponentDef(id = "root", scaffold = ScaffoldComponent()),
                ComponentDef(id = "t1", text = TextComponent()),
            )
        val data =
            mapOf<String, Any?>(
                "title" to "Test",
                "count" to 42.0,
            )

        vm.handleFaceUpdateForTest(
            FaceUpdateMsg(
                scope = "app:app",
                app_id = "app",
                face_id = "main",
                components = components,
                data_ = data,
            ),
        )

        val face = vm.apps.value[0].faces[0]
        assertEquals(2, face.components.size)
        assertNotNull(face.components["root"]?.scaffold)
        assertNotNull(face.components["t1"]?.text)
        assertEquals("Test", face.data["title"])
        assertEquals(42.0, face.data["count"])
    }

    // -----------------------------------------------------------------------
    // $form preservation: server must never wipe in-progress drafts on refresh.
    // -----------------------------------------------------------------------

    @Test
    fun `faceList preserves per-face form scope across re-broadcast`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "app", label = "App", icon = "a", position = 0))),
        )
        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "app",
                faces = listOf(FaceInfo(face_id = "f1", label = "F1", position = 0)),
            ),
        )

        // User types into a TextField — captured into $form.
        vm.setFormValue("app", "f1", "draft_text", "in progress")
        assertEquals(
            "in progress",
            vm.apps.value[0]
                .faces[0]
                .form["draft_text"],
        )

        // Server re-broadcasts faceList (e.g., after reconnect). Must NOT wipe.
        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "app",
                faces = listOf(FaceInfo(face_id = "f1", label = "F1 Updated", position = 0)),
            ),
        )
        assertEquals(
            "in progress",
            vm.apps.value[0]
                .faces[0]
                .form["draft_text"],
        )
        assertEquals(
            "F1 Updated",
            vm.apps.value[0]
                .faces[0]
                .label,
        )
    }

    @Test
    fun `faceUpdate preserves per-face form scope on existing face`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "app", label = "App", icon = "a", position = 0))),
        )
        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "app",
                faces = listOf(FaceInfo(face_id = "f1", label = "F1", position = 0)),
            ),
        )
        vm.setFormValue("app", "f1", "draft_text", "in progress")

        // Server pushes a face update — components/data change, $form survives.
        vm.handleFaceUpdateForTest(
            FaceUpdateMsg(
                scope = "app:app",
                app_id = "app",
                face_id = "f1",
                components = listOf(ComponentDef(id = "root", scaffold = ScaffoldComponent())),
                data_ = mapOf("title" to "New"),
            ),
        )
        assertEquals(
            "form scope must persist across faceUpdate on existing face",
            "in progress",
            vm.apps.value[0]
                .faces[0]
                .form["draft_text"],
        )
    }

    @Test
    fun `faceUpdate creates face if not in faceList yet`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "app", label = "App", icon = "a", position = 0))),
        )

        vm.handleFaceUpdateForTest(
            FaceUpdateMsg(
                scope = "app:app",
                app_id = "app",
                face_id = "new-face",
                components = emptyList(),
                data_ = emptyMap<String, Any?>(),
            ),
        )

        assertEquals(
            1,
            vm.apps.value[0]
                .faces.size,
        )
        assertEquals(
            "new-face",
            vm.apps.value[0]
                .faces[0]
                .faceId,
        )
    }

    // -----------------------------------------------------------------------
    // handleNavigate
    // -----------------------------------------------------------------------

    @Test
    fun `navigate switches active app index`() {
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "home", label = "Home", icon = "home", position = 0),
                    AppInfo(app_id = "tracker", label = "Tracker", icon = "t", position = 1),
                ),
            ),
        )

        vm.handleNavigateForTest(NavigateMsg(app_id = "tracker"))
        assertEquals(1, vm.activeAppIndex.value)
    }

    // -----------------------------------------------------------------------
    // switchApp
    // -----------------------------------------------------------------------

    @Test
    fun `switchApp updates active index for valid index`() {
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "a", label = "A", icon = "a", position = 0),
                    AppInfo(app_id = "b", label = "B", icon = "b", position = 1),
                ),
            ),
        )

        vm.switchApp(1)
        assertEquals(1, vm.activeAppIndex.value)
    }

    @Test
    fun `switchApp ignores out-of-bounds, negative, and empty-list calls`() {
        // Empty-list call before any apps loaded.
        vm.switchApp(0)
        assertEquals(0, vm.activeAppIndex.value)

        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "a", label = "A", icon = "a", position = 0))),
        )
        vm.switchApp(5)
        assertEquals(0, vm.activeAppIndex.value)
        vm.switchApp(-1)
        assertEquals(0, vm.activeAppIndex.value)
    }

    @Test
    fun `switchApp records lastSubscribedScope and no-ops on same scope`() {
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "home", label = "Home", icon = "home", position = 0),
                    AppInfo(app_id = "weather", label = "Weather", icon = "w", position = 1),
                ),
            ),
        )

        vm.switchApp(1)
        assertEquals("app:weather", vm.lastSubscribedScopeForTest())

        val before = vm.lastSubscribedScopeForTest()
        vm.switchApp(1)
        assertEquals(before, vm.lastSubscribedScopeForTest())

        vm.switchApp(0)
        assertEquals("home", vm.lastSubscribedScopeForTest())
    }

    @Test
    fun `switchFace does not change subscribed scope`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "weather", label = "W", icon = "w", position = 0))),
        )
        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "weather",
                faces =
                listOf(
                    FaceInfo(face_id = "now", label = "Now", position = 0),
                    FaceInfo(face_id = "week", label = "Week", position = 1),
                ),
            ),
        )
        vm.switchApp(0)
        val scopeAfterAppSwitch = vm.lastSubscribedScopeForTest()

        vm.switchFace("weather", 1)
        assertEquals(1, vm.apps.value[0].activeFaceIndex)
        assertEquals(scopeAfterAppSwitch, vm.lastSubscribedScopeForTest())
    }

    // -----------------------------------------------------------------------
    // sendChatInput — local echo + thinking state
    // -----------------------------------------------------------------------

    @Test
    fun `sendChatInput adds local user message with stamped clientMsgId`() {
        vm.sendChatInput("app:weather", "What's the forecast?")

        val msgs = vm.chatMessagesByApp.value["weather"]
        assertEquals(1, msgs?.size)
        assertEquals(ChatRole.CHAT_ROLE_USER, msgs!![0].role)
        assertEquals("What's the forecast?", msgs[0].text)
        assertNotNull("optimistic bubble must carry a clientMsgId", msgs[0].client_msg_id)
    }

    @Test
    fun `sendChatInput marks scope as thinking when connected`() {
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        assertEquals(emptySet<String>(), vm.thinkingScopes.value)
        vm.sendChatInput("app:weather", "Hello")
        assertEquals(setOf("app:weather"), vm.thinkingScopes.value)
        assertEquals(VoiceStateValue.VOICE_STATE_VALUE_IDLE, vm.voiceState.value.state)
    }

    @Test
    fun `sendChatInput stays idle when disconnected (goes to offline queue)`() {
        assertEquals(MoumantaiTransport.ConnectionState.DISCONNECTED, vm.connectionState.value)
        vm.sendChatInput("app:weather", "Hello")
        assertEquals(VoiceStateValue.VOICE_STATE_VALUE_IDLE, vm.voiceState.value.state)
        assertEquals(emptySet<String>(), vm.thinkingScopes.value)
    }

    // -----------------------------------------------------------------------
    // /reset interception
    // -----------------------------------------------------------------------

    @Test
    fun `slash reset while connected sends resetConversation and suppresses optimistic bubble`() {
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.sendChatInput("app:weather", "/reset")

        assertTrue(
            "reset must not push a local echo",
            vm.chatMessagesByApp.value["weather"].isNullOrEmpty(),
        )
        assertEquals(VoiceStateValue.VOICE_STATE_VALUE_IDLE, vm.voiceState.value.state)
    }

    @Test
    fun `slash reset while disconnected emits transient notice and drops the command`() {
        val notices = mutableListOf<TransientNotice>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.transientNotice.collect { notices.add(it) }
            }
        try {
            vm.sendChatInput("home", "/reset")
            assertTrue(
                "offline reset must not push a bubble",
                vm.chatMessagesByApp.value["home"].isNullOrEmpty(),
            )
            assertTrue("a transient notice should fire", notices.isNotEmpty())
        } finally {
            job.cancel()
        }
    }

    // -----------------------------------------------------------------------
    // clientMsgId reconciliation against the projected window
    // -----------------------------------------------------------------------

    @Test
    fun `a projected row carrying the send's clientMsgId replaces its bubble, others stay`() {
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.sendChatInput("home", "acked")
        vm.sendChatInput("home", "still in flight")
        val (acked, inFlight) = vm.chatMessagesByApp.value["home"]!!.map { it.client_msg_id!! }

        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                scope = "home",
                conversationId = "conv-A",
                entries = listOf(
                    ChatWindowEntry(
                        id = "server-1",
                        seq = 1,
                        role = ChatRole.CHAT_ROLE_USER,
                        text = "acked",
                        created_at = "t",
                        client_msg_id = acked,
                    ),
                ),
            ),
        )

        val list = vm.chatMessagesByApp.value["home"]!!
        assertEquals(listOf("server-1", "local-$inFlight"), list.map { it.id })
    }

    @Test
    fun `a projected row cancels its send's TTL so it never flips to unsent`() {
        val scheduler = TestCoroutineScheduler()
        Dispatchers.resetMain()
        Dispatchers.setMain(StandardTestDispatcher(scheduler))
        val vm = AppViewModel()
        try {
            vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
            vm.sendChatInput("home", "hi")
            val cmid = vm.chatMessagesByApp.value["home"]!!
                .single()
                .client_msg_id!!

            vm.handleProjectionSnapshotForTest(
                chatSnapshot(
                    scope = "home",
                    conversationId = "conv-A",
                    entries = listOf(
                        ChatWindowEntry(
                            id = "server-1",
                            seq = 1,
                            role = ChatRole.CHAT_ROLE_USER,
                            text = "hi",
                            created_at = "t",
                            client_msg_id = cmid,
                            status = TurnStatus.TURN_STATUS_PENDING,
                        ),
                    ),
                ),
            )
            scheduler.advanceTimeBy(AppViewModel.OPTIMISTIC_TTL_MS + 100)
            scheduler.runCurrent()

            assertEquals(
                TurnStatus.TURN_STATUS_PENDING,
                vm.chatMessagesByApp.value["home"]!!
                    .single()
                    .status,
            )
        } finally {
            Dispatchers.resetMain()
            Dispatchers.setMain(UnconfinedTestDispatcher())
        }
    }

    // -----------------------------------------------------------------------
    // Full message sequence
    // -----------------------------------------------------------------------

    @Test
    fun `full lifecycle - appList, faceList, faceUpdate, navigate`() {
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "home", label = "Home", icon = "home", position = 0),
                    AppInfo(app_id = "tracker", label = "Tracker", icon = "payments", position = 1),
                ),
            ),
        )
        assertEquals(2, vm.apps.value.size)

        vm.handleFaceListForTest(
            FaceListMsg(
                app_id = "tracker",
                faces = listOf(FaceInfo(face_id = "summary", label = "Summary", position = 0)),
            ),
        )
        assertEquals(
            1,
            vm.apps.value[1]
                .faces.size,
        )

        val components = listOf(ComponentDef(id = "root", scaffold = ScaffoldComponent()))
        vm.handleFaceUpdateForTest(
            FaceUpdateMsg(
                scope = "app:tracker",
                app_id = "tracker",
                face_id = "summary",
                components = components,
                data_ = mapOf("total" to "$15.00"),
            ),
        )
        assertEquals(
            1,
            vm.apps.value[1]
                .faces[0]
                .components.size,
        )
        assertEquals(
            "$15.00",
            vm.apps.value[1]
                .faces[0]
                .data["total"],
        )

        vm.handleNavigateForTest(NavigateMsg(app_id = "tracker"))
        assertEquals(1, vm.activeAppIndex.value)
    }

    // -----------------------------------------------------------------------
    // Optimistic TTL (15s → unsent) + retry
    // -----------------------------------------------------------------------

    @Test
    fun `sendChatInput stamps the optimistic bubble status (PENDING when connected, null when offline)`() {
        // Connected: TURN_STATUS_PENDING (in-flight server turn).
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.sendChatInput("home", "hi")
        assertEquals(
            TurnStatus.TURN_STATUS_PENDING,
            vm.chatMessagesByApp.value["home"]!!
                .single()
                .status,
        )

        // Disconnected: null status (no turn in flight; bubble is offline-only).
        val vm2 = AppViewModel()
        vm2.sendChatInput("home", "hi")
        assertNull(
            vm2.chatMessagesByApp.value["home"]!!
                .single()
                .status,
        )
    }

    @Test
    fun `optimistic bubble flips to unsent after 15s if no server echo`() {
        val scheduler = TestCoroutineScheduler()
        Dispatchers.resetMain()
        Dispatchers.setMain(StandardTestDispatcher(scheduler))
        val vm = AppViewModel()
        try {
            vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
            vm.sendChatInput("home", "hi")
            assertEquals(
                TurnStatus.TURN_STATUS_PENDING,
                vm.chatMessagesByApp.value["home"]!!
                    .single()
                    .status,
            )

            scheduler.advanceTimeBy(AppViewModel.OPTIMISTIC_TTL_MS + 100)
            scheduler.runCurrent()

            val bubble = vm.chatMessagesByApp.value["home"]!!.single()
            // UNSENT_STATUS is the local "we gave up waiting" sentinel
            // (TURN_STATUS_UNSPECIFIED in the proto enum — never sent on the wire).
            assertEquals(AppViewModel.UNSENT_STATUS, bubble.status)
            assertEquals(emptySet<String>(), vm.thinkingScopes.value)
        } finally {
            Dispatchers.resetMain()
            Dispatchers.setMain(UnconfinedTestDispatcher())
        }
    }

    @Test
    fun `retryChatMessage flips unsent back to pending and re-schedules the TTL`() {
        val scheduler = TestCoroutineScheduler()
        Dispatchers.resetMain()
        Dispatchers.setMain(StandardTestDispatcher(scheduler))
        val vm = AppViewModel()
        try {
            vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
            vm.sendChatInput("home", "hi")
            val cmid =
                vm.chatMessagesByApp.value["home"]!!
                    .single()
                    .client_msg_id!!

            scheduler.advanceTimeBy(AppViewModel.OPTIMISTIC_TTL_MS + 100)
            scheduler.runCurrent()
            assertEquals(
                AppViewModel.UNSENT_STATUS,
                vm.chatMessagesByApp.value["home"]!!
                    .single()
                    .status,
            )

            vm.retryChatMessage("home", cmid)
            assertEquals(
                TurnStatus.TURN_STATUS_PENDING,
                vm.chatMessagesByApp.value["home"]!!
                    .single()
                    .status,
            )
            assertEquals(setOf("home"), vm.thinkingScopes.value)
        } finally {
            Dispatchers.resetMain()
            Dispatchers.setMain(UnconfinedTestDispatcher())
        }
    }

    @Test
    fun `retryChatMessage is a no-op when the bubble is not in unsent state`() {
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.sendChatInput("home", "hi")
        val cmid =
            vm.chatMessagesByApp.value["home"]!!
                .single()
                .client_msg_id!!
        vm.retryChatMessage("home", cmid)
        assertEquals(
            TurnStatus.TURN_STATUS_PENDING,
            vm.chatMessagesByApp.value["home"]!!
                .single()
                .status,
        )
    }

    // -----------------------------------------------------------------------
    // resetNotice (sibling-reset banner)
    // -----------------------------------------------------------------------

    @Test
    fun `resetNotice from another device flashes the banner for the scope`() {
        assertTrue(vm.resetNoticeByScope.value.isEmpty())
        vm.handleResetNotice(
            ResetNoticeMsg(
                scope = "home",
                conversation_id = "new-conv-abc",
                requester_session_id = "other-session-xyz",
                timestamp = "2026-04-22T12:34:56Z",
            ),
        )
        val flash = vm.resetNoticeByScope.value["home"]
        assertNotNull(flash)
        assertEquals("new-conv-abc", flash!!.conversationId)
        assertEquals("2026-04-22T12:34:56Z", flash.timestamp)
    }

    @Test
    fun `resetNotice for different scopes tracked independently`() {
        vm.handleResetNotice(
            ResetNoticeMsg(
                scope = "home",
                conversation_id = "c1",
                requester_session_id = "sibling",
                timestamp = "t1",
            ),
        )
        vm.handleResetNotice(
            ResetNoticeMsg(
                scope = "app:tracker",
                conversation_id = "c2",
                requester_session_id = "sibling",
                timestamp = "t2",
            ),
        )
        val byScope = vm.resetNoticeByScope.value
        assertEquals(setOf("home", "app:tracker"), byScope.keys)
        assertEquals("c1", byScope["home"]?.conversationId)
        assertEquals("c2", byScope["app:tracker"]?.conversationId)
    }

    @Test
    fun `resetNotice banner auto-clears after the flash window`() {
        val scheduler = TestCoroutineScheduler()
        Dispatchers.resetMain()
        Dispatchers.setMain(StandardTestDispatcher(scheduler))
        val vm = AppViewModel()
        try {
            vm.handleResetNotice(
                ResetNoticeMsg(
                    scope = "home",
                    conversation_id = "cN",
                    requester_session_id = "sibling",
                    timestamp = "t",
                ),
            )
            assertTrue(vm.resetNoticeByScope.value.containsKey("home"))

            scheduler.advanceTimeBy(AppViewModel.RESET_NOTICE_FLASH_MS + 100)
            scheduler.runCurrent()

            assertTrue(
                "banner should auto-clear after RESET_NOTICE_FLASH_MS",
                vm.resetNoticeByScope.value["home"] == null,
            )
        } finally {
            Dispatchers.resetMain()
            Dispatchers.setMain(UnconfinedTestDispatcher())
        }
    }

    // -----------------------------------------------------------------------
    // Offline-queue staleness rejection
    // -----------------------------------------------------------------------

    @Test
    fun `a message queued offline claims the conversation the chat snapshot named`() {
        val queue = OfflineQueue(tmp.newFolder("files"))
        val transport = CapturingTransport()
        vm.attachForTest(transport, queue)
        vm.handleProjectionSnapshotForTest(chatSnapshot(scope = "home", conversationId = "conv-A"))

        vm.sendChatInput("home", "typed while offline")
        assertEquals("conv-A", queue.peek().single().originConversationId)

        // The replay is where the claim reaches the wire.
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.flushOfflineQueueForTest()
        val replay = transport.sent.mapNotNull { it.chat_input }.single()
        assertEquals("typed while offline", replay.text)
        assertEquals("conv-A", replay.origin_conversation_id)
    }

    @Test
    fun `a snapshot with no conversation yet makes a queued message claim nothing`() {
        val queue = OfflineQueue(tmp.newFolder("files"))
        vm.attachForTest(CapturingTransport(), queue)
        vm.handleProjectionSnapshotForTest(chatSnapshot(scope = "home", conversationId = "conv-A"))
        // The scope was unbound (app reinstalled, host state wiped): no claim now.
        vm.handleProjectionSnapshotForTest(chatSnapshot(scope = "home", conversationId = ""))

        vm.sendChatInput("home", "typed while offline")

        assertNull(queue.peek().single().originConversationId)
    }

    @Test
    fun `a refusal naming a queued message ends its bubble instead of leaving it looking sent`() {
        val queue = OfflineQueue(tmp.newFolder("files"))
        vm.attachForTest(CapturingTransport(), queue)
        vm.handleProjectionSnapshotForTest(chatSnapshot(scope = "home", conversationId = "conv-A"))
        vm.sendChatInput("home", "typed while offline")
        val cmid = vm.chatMessagesByApp.value["home"]!!
            .single()
            .client_msg_id!!

        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.flushOfflineQueueForTest()
        assertTrue("the replay consumed the queued item", queue.peek().isEmpty())
        vm.handleTransportErrorForTest(
            ErrorMessage(
                code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_STALE_CONVERSATION,
                message = "the conversation moved on while this message was queued",
                client_msg_id = cmid,
            ),
        )

        val bubble = vm.chatMessagesByApp.value["home"]!!.single()
        assertEquals(AppViewModel.UNSENT_STATUS, bubble.status)
        assertTrue("nothing is re-queued", queue.peek().isEmpty())
    }

    @Test
    fun `a refusal naming a live send ends its pending bubble`() {
        vm.attachForTest(CapturingTransport(), null)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.sendChatInput("home", "hi")
        val cmid = vm.chatMessagesByApp.value["home"]!!
            .single()
            .client_msg_id!!

        vm.handleTransportErrorForTest(
            ErrorMessage(
                code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_RATE_LIMITED,
                message = "slow down",
                client_msg_id = cmid,
            ),
        )

        assertEquals(
            AppViewModel.UNSENT_STATUS,
            vm.chatMessagesByApp.value["home"]!!
                .single()
                .status,
        )
        assertEquals(emptySet<String>(), vm.thinkingScopes.value)
    }

    @Test
    fun `stale_conversation error emits a transient notice`() {
        val notices = mutableListOf<TransientNotice>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.transientNotice.collect { notices.add(it) }
            }
        try {
            vm.handleTransportErrorForTest(
                ErrorMessage(
                    code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_STALE_CONVERSATION,
                    message = "Conversation advanced while offline",
                    client_msg_id = "cmid-1",
                ),
            )

            assertEquals(1, notices.size)
            assertTrue(
                "notice should mention dropped / advanced wording; got: ${notices[0].text}",
                notices[0].text.contains("conversation advanced", ignoreCase = true),
            )
        } finally {
            job.cancel()
        }
    }

    @Test
    fun `non-stale error codes do not emit the stale_conversation notice`() {
        val notices = mutableListOf<TransientNotice>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.transientNotice.collect { notices.add(it) }
            }
        try {
            vm.handleTransportErrorForTest(
                ErrorMessage(
                    code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_RATE_LIMITED,
                    message = "slow down",
                    retry_after_ms = 1_000,
                ),
            )
            assertTrue(
                "rate_limited must not trigger the stale_conversation notice",
                notices.none { it.text.contains("conversation advanced", ignoreCase = true) },
            )
        } finally {
            job.cancel()
        }
    }

    // -----------------------------------------------------------------------
    // handleUiActionEscalated
    // -----------------------------------------------------------------------

    @Test
    fun `uiActionEscalated emits openChatForScope when scope matches active app`() {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = "diet-tracker", label = "Diet", icon = "diet", position = 0))),
        )
        vm.switchApp(0)

        val emitted = mutableListOf<String>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.openChatForScope.collect { emitted.add(it) }
            }
        try {
            vm.handleUiActionEscalatedForTest(UiActionEscalated(scope = "app:diet-tracker"))
            assertEquals("matching scope must emit openChatForScope", 1, emitted.size)
            assertEquals("app:diet-tracker", emitted[0])
        } finally {
            job.cancel()
        }
    }

    @Test
    fun `uiActionEscalated is a no-op when scope does not match active app`() {
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "diet-tracker", label = "Diet", icon = "diet", position = 0),
                    AppInfo(app_id = "budget", label = "Budget", icon = "money", position = 1),
                ),
            ),
        )
        vm.switchApp(0) // active = diet-tracker

        val emitted = mutableListOf<String>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.openChatForScope.collect { emitted.add(it) }
            }
        try {
            // scope is for a different app — must be a no-op
            vm.handleUiActionEscalatedForTest(UiActionEscalated(scope = "app:budget"))
            assertTrue("mismatched scope must NOT emit openChatForScope", emitted.isEmpty())
        } finally {
            job.cancel()
        }
    }

    // -----------------------------------------------------------------------
    // handleChatHistory + loadOlderChat
    // -----------------------------------------------------------------------

    @Test
    fun `handleChatHistory prepends entries deduped by id`() {
        // Seed the log with an existing entry. A snapshot seeds the load-older
        // state for its scope, so the in-flight mark has to come AFTER it.
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                scope = "home",
                conversationId = "conv-1",
                entries =
                listOf(
                    ChatWindowEntry(
                        id = "existing",
                        seq = 10,
                        role = ChatRole.CHAT_ROLE_ASSISTANT,
                        text = "existing-text",
                        created_at = "t",
                    ),
                ),
            ),
        )
        assertEquals(1, vm.chatMessagesByApp.value["home"]!!.size)

        // A page is only accepted while a fetch is in flight for the scope
        // (see handleChatHistory) — that is what discards a post-reset page.
        vm.setLoadOlderInflightForTest("home", generation = 0L)

        // Server responds with older history that overlaps on "existing".
        vm.handleChatHistoryForTest(
            ChatHistoryMsg(
                scope = "home",
                conversation_id = "conv-1",
                entries =
                listOf(
                    ChatWindowEntry(
                        id = "old-1",
                        seq = 5,
                        role = ChatRole.CHAT_ROLE_USER,
                        text = "older-1",
                        created_at = "t",
                    ),
                    // Duplicate id — should be skipped; in-memory copy wins.
                    ChatWindowEntry(
                        id = "existing",
                        seq = 10,
                        role = ChatRole.CHAT_ROLE_ASSISTANT,
                        text = "should-be-ignored",
                        created_at = "t",
                    ),
                ),
                has_more = true,
            ),
        )

        val log = vm.chatMessagesByApp.value["home"]!!
        // "old-1" prepended; "existing" deduplicated (in-memory copy wins).
        assertEquals(2, log.size)
        assertEquals("old-1", log[0].id)
        assertEquals("existing-text", log[1].text) // original text preserved
    }

    @Test
    fun `handleChatHistory with hasMore=false transitions state to EXHAUSTED`() {
        vm.handleProjectionSnapshotForTest(chatSnapshot(scope = "home", conversationId = "conv-1"))
        vm.setLoadOlderInflightForTest("home", generation = 0L)

        vm.handleChatHistoryForTest(
            ChatHistoryMsg(
                scope = "home",
                conversation_id = "conv-1",
                entries = emptyList(),
                has_more = false,
            ),
        )

        val state = vm.loadOlder.value["home"]?.state
        assertEquals(AppViewModel.LoadOlderState.EXHAUSTED, state)
    }

    @Test
    fun `handleChatHistory with hasMore=true leaves state IDLE`() {
        vm.handleProjectionSnapshotForTest(chatSnapshot(scope = "home", conversationId = "conv-1"))
        vm.setLoadOlderInflightForTest("home", generation = 0L)

        vm.handleChatHistoryForTest(
            ChatHistoryMsg(
                scope = "home",
                conversation_id = "conv-1",
                entries =
                listOf(
                    ChatWindowEntry(
                        id = "m1",
                        seq = 3,
                        role = ChatRole.CHAT_ROLE_USER,
                        text = "old",
                        created_at = "t",
                    ),
                ),
                has_more = true,
            ),
        )

        val state = vm.loadOlder.value["home"]?.state
        assertEquals(AppViewModel.LoadOlderState.IDLE, state)
    }

    @Test
    fun `handleChatHistory for a page nobody asked for is discarded`() {
        vm.handleProjectionSnapshotForTest(chatSnapshot(scope = "home", conversationId = "conv-new"))

        // Nothing in flight for the scope: this page cannot be the answer to a
        // request this client made.
        vm.handleChatHistoryForTest(
            ChatHistoryMsg(
                scope = "home",
                conversation_id = "conv-old",
                entries =
                listOf(
                    ChatWindowEntry(
                        id = "stale-1",
                        seq = 1,
                        role = ChatRole.CHAT_ROLE_USER,
                        text = "stale",
                        created_at = "t",
                    ),
                ),
                has_more = true,
            ),
        )

        assertTrue(vm.chatMessagesByApp.value["home"]!!.isEmpty())
    }

    @Test
    fun `handleChatHistory for a superseded generation is discarded`() {
        // A fetch goes out under generation 3...
        vm.setLoadOlderInflightForTest("home", generation = 3L)
        // ...then the scope rebinds (reset / replaced app row) to generation 4.
        vm.setStampGenerationForTest("home", 4L)

        vm.handleChatHistoryForTest(
            ChatHistoryMsg(
                scope = "home",
                conversation_id = "conv-old",
                entries =
                listOf(
                    ChatWindowEntry(
                        id = "stale-1",
                        seq = 1,
                        role = ChatRole.CHAT_ROLE_USER,
                        text = "stale",
                        created_at = "t",
                    ),
                ),
                has_more = true,
            ),
        )

        assertTrue(vm.chatMessagesByApp.value["home"].orEmpty().isEmpty())
    }

    @Test
    fun `a chat snapshot seeds the paging cursor and can reach EXHAUSTED`() {
        // has_more=false on the authoritative window is the only thing that can
        // tell a client it is already at the beginning of the conversation.
        vm.handleProjectionSnapshotForTest(
            ProjectionSnapshot(
                stamp = Stamp(epoch = 7L, generation = 2L, revision = 11L),
                resource = ResourceId(
                    kind = ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT,
                    scope = "home",
                ),
                chat = ChatSnapshot(
                    entries = listOf(
                        ChatWindowEntry(
                            id = "m1",
                            seq = 40,
                            role = ChatRole.CHAT_ROLE_USER,
                            text = "hi",
                            created_at = "t",
                        ),
                    ),
                    through_seq = 40L,
                    has_more = false,
                ),
            ),
        )

        assertEquals(
            AppViewModel.LoadOlderState.EXHAUSTED,
            vm.loadOlder.value["home"]?.state,
        )
        assertEquals(40L, vm.minSeqForTest("home")!!)
    }

    @Test
    fun `a RUNNING turn status marks the scope thinking without a local send`() {
        // Server state, not an echo: this device never sent the prompt.
        vm.handleProjectionSnapshotForTest(
            ProjectionSnapshot(
                stamp = Stamp(epoch = 7L, generation = 2L, revision = 11L),
                resource = ResourceId(
                    kind = ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT,
                    scope = "home",
                ),
                chat = ChatSnapshot(
                    entries = emptyList(),
                    through_seq = -1L,
                    has_more = false,
                    turn_status = TurnStatus.TURN_STATUS_RUNNING,
                ),
            ),
        )
        assertTrue(vm.thinkingScopes.value.contains("home"))

        vm.handleProjectionSnapshotForTest(
            ProjectionSnapshot(
                stamp = Stamp(epoch = 7L, generation = 2L, revision = 12L),
                resource = ResourceId(
                    kind = ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT,
                    scope = "home",
                ),
                chat = ChatSnapshot(
                    entries = emptyList(),
                    through_seq = -1L,
                    has_more = false,
                    turn_status = TurnStatus.TURN_STATUS_COMPLETED,
                ),
            ),
        )
        assertTrue(!vm.thinkingScopes.value.contains("home"))
    }

    @Test
    fun `every non-OK ui action status reaches the user`() {
        val notices = mutableListOf<TransientNotice>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.transientNotice.collect { notices.add(it) }
            }
        try {
            runUiActionStatuses()

            assertEquals(3, notices.size)
            assertTrue(notices[0].text.contains("amount"))
            assertTrue(notices[1].text.contains("busy"))
            assertEquals("the ledger is closed", notices[2].text)
        } finally {
            job.cancel()
        }
    }

    /** The four statuses a tap can come back with, in order. */
    private fun runUiActionStatuses() {
        vm.handleUiActionResult(
            UiActionResult(
                client_command_id = "c-1",
                status = UiActionStatus.UI_ACTION_STATUS_MISSING_INPUTS,
                fields = listOf("amount", "description"),
            ),
        )
        vm.handleUiActionResult(
            UiActionResult(
                client_command_id = "c-2",
                status = UiActionStatus.UI_ACTION_STATUS_BUSY,
            ),
        )
        vm.handleUiActionResult(
            UiActionResult(
                client_command_id = "c-3",
                status = UiActionStatus.UI_ACTION_STATUS_ERROR,
                error = "the ledger is closed",
            ),
        )
        // OK is the one status with no message: the face refresh IS the feedback.
        vm.handleUiActionResult(
            UiActionResult(client_command_id = "c-4", status = UiActionStatus.UI_ACTION_STATUS_OK),
        )
    }

    @Test
    fun `loadOlderChat is no-op while LOADING and transitions to LOADING when IDLE`() {
        val transport = CapturingTransport()
        vm.attachForTest(transport, null)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.setLoadOlderStateForTest("home", AppViewModel.LoadOlderState.LOADING)

        // LOADING → no-op
        vm.loadOlderChat("home")
        assertTrue("LOADING must be a no-op", transport.sent.none { it.fetch_older != null })

        vm.setLoadOlderStateForTest("home", AppViewModel.LoadOlderState.IDLE)
        // The in-flight marker is the scope's stamp generation, so a page that
        // lands after a rebind can be told apart from the one we asked for.
        vm.setStampGenerationForTest("home", 5L)
        vm.loadOlderChat("home")

        // State should move to LOADING.
        assertEquals(
            "IDLE → should transition to LOADING after call",
            AppViewModel.LoadOlderState.LOADING,
            vm.loadOlder.value["home"]?.state,
        )
        assertEquals(5L, vm.loadOlder.value["home"]?.inflightGeneration)
        assertEquals("home", transport.sent.single { it.fetch_older != null }.fetch_older!!.scope)
    }

    @Test
    fun `a page request in flight when the socket drops is given up`() {
        val transport = CapturingTransport()
        vm.attachForTest(transport, null)
        vm.wireTransportCallbacksForTest(transport)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.loadOlderChat("home")
        assertEquals(AppViewModel.LoadOlderState.LOADING, vm.loadOlder.value["home"]?.state)

        transport.onConnectionState!!.invoke(MoumantaiTransport.ConnectionState.DISCONNECTED)

        assertEquals(AppViewModel.LoadOlderState.IDLE, vm.loadOlder.value["home"]?.state)
        assertNull(vm.loadOlder.value["home"]?.inflightGeneration)
    }

    @Test
    fun `load older while disconnected sends nothing and stays idle`() {
        val transport = CapturingTransport()
        vm.attachForTest(transport, null)

        vm.loadOlderChat("home")

        assertTrue(transport.sent.none { it.fetch_older != null })
        assertTrue(vm.loadOlder.value["home"]?.state != AppViewModel.LoadOlderState.LOADING)
    }

    @Test
    fun `an error naming no send gives up an in-flight page request`() {
        vm.attachForTest(CapturingTransport(), null)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.loadOlderChat("home")
        assertEquals(AppViewModel.LoadOlderState.LOADING, vm.loadOlder.value["home"]?.state)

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
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(scope = "home", conversationId = "", turnStatus = TurnStatus.TURN_STATUS_UNSPECIFIED),
        )

        assertTrue(vm.thinkingScopes.value.isEmpty())
    }

    @Test
    fun `a reset window replaces the log and its no-turn-yet status reads as idle`() {
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                scope = "home",
                conversationId = "conv-A",
                entries = listOf(
                    ChatWindowEntry(id = "m1", seq = 4L, role = ChatRole.CHAT_ROLE_USER, text = "hi", client_msg_id = "cmid-other-device"),
                ),
                turnStatus = TurnStatus.TURN_STATUS_RUNNING,
            ),
        )
        assertTrue("home" in vm.thinkingScopes.value)

        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                scope = "home",
                conversationId = "conv-B",
                generation = 3L,
                entries = listOf(
                    ChatWindowEntry(id = "divider-3", seq = 5L, role = ChatRole.CHAT_ROLE_SYSTEM, text = "reset"),
                ),
                turnStatus = TurnStatus.TURN_STATUS_UNSPECIFIED,
            ),
        )

        assertEquals(listOf("divider-3"), vm.chatMessagesByApp.value["home"]!!.map { it.id })
        assertTrue(vm.thinkingScopes.value.isEmpty())
    }

    @Test
    fun `loaded older pages survive the next window and go on a rebind`() {
        val transport = CapturingTransport()
        vm.attachForTest(transport, null)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(scope = "home", conversationId = "conv-A", entries = chatRows(100L..149L), hasMore = true),
        )
        // Two pages back: a window plus two pages is more than one window's worth.
        for (page in listOf(50L..99L, 0L..49L)) {
            vm.loadOlderChat("home")
            vm.handleChatHistoryForTest(
                ChatHistoryMsg(scope = "home", conversation_id = "conv-A", entries = chatRows(page), has_more = true),
            )
        }
        assertEquals(listOf(100L, 50L), transport.sent.mapNotNull { it.fetch_older?.before_seq })
        assertEquals((0L..149L).map { "m$it" }, vm.chatMessagesByApp.value["home"]!!.map { it.id })

        // The window moves on by one row. Everything older than it stays,
        // including the row that just slid out of it.
        vm.handleProjectionDeltaForTest(
            ProjectionDelta(
                stamp = Stamp(epoch = 7L, generation = 2L, revision = 1L),
                resource = ResourceId(kind = ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT, scope = "home"),
                chat = ChatDelta(entries = chatRows(101L..150L)),
            ),
        )
        assertEquals((0L..150L).map { "m$it" }, vm.chatMessagesByApp.value["home"]!!.map { it.id })
        assertEquals(0L, vm.minSeqForTest("home"))

        // A reset rebinds the scope: the pages belong to another log.
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                scope = "home",
                conversationId = "conv-B",
                generation = 3L,
                entries = listOf(ChatWindowEntry(id = "divider-3", seq = 151L, role = ChatRole.CHAT_ROLE_SYSTEM, text = "reset")),
            ),
        )
        assertEquals(listOf("divider-3"), vm.chatMessagesByApp.value["home"]!!.map { it.id })
        assertEquals(151L, vm.minSeqForTest("home"))
    }

    @Test
    fun `a page that would overflow the log keeps its newest rows and ends paging`() {
        vm.attachForTest(CapturingTransport(), null)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        val held = AppViewModel.CHAT_LOG_CAP - 10
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(scope = "home", conversationId = "conv-A", entries = chatRows(1000L until 1000L + held), hasMore = true),
        )

        vm.loadOlderChat("home")
        vm.handleChatHistoryForTest(
            ChatHistoryMsg(scope = "home", conversation_id = "conv-A", entries = chatRows(950L..999L), has_more = true),
        )

        val log = vm.chatMessagesByApp.value["home"]!!
        assertEquals(AppViewModel.CHAT_LOG_CAP, log.size)
        // The rows adjacent to what was held, so the log has no gap...
        assertEquals("m990", log.first().id)
        assertEquals(990L, vm.minSeqForTest("home"))
        // ...and no further page it would have to drop again.
        assertEquals(AppViewModel.LoadOlderState.EXHAUSTED, vm.loadOlder.value["home"]?.state)
    }

    @Test
    fun `a reset notice leaves the fresh snapshot's paging alone`() {
        // The snapshot of the reset conversation may land before the notice.
        vm.handleProjectionSnapshotForTest(
            chatSnapshot(
                scope = "home",
                conversationId = "conv-B",
                generation = 3L,
                entries = listOf(
                    ChatWindowEntry(id = "divider-3", seq = 5L, role = ChatRole.CHAT_ROLE_SYSTEM, text = "reset"),
                ),
                hasMore = false,
            ),
        )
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
        assertEquals(5L, vm.minSeqForTest("home"))
    }

    // -----------------------------------------------------------------------
    // Held image bytes
    // -----------------------------------------------------------------------

    @Test
    fun `only the newest unsent images are held for a retry`() {
        val transport = CapturingTransport()
        vm.attachForTest(transport, null)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        val sends = AppViewModel.PENDING_IMAGE_LIMIT + 1
        repeat(sends) { i -> vm.sendChatInput("home", "photo $i", imageBytes = byteArrayOf(i.toByte())) }
        val cmids = vm.chatMessagesByApp.value["home"]!!.map { it.client_msg_id!! }
        // Every one is refused and never retried — until now.
        for (cmid in cmids) {
            vm.handleTransportErrorForTest(
                ErrorMessage(code = ProtocolErrorCode.PROTOCOL_ERROR_CODE_RATE_LIMITED, message = "slow down", client_msg_id = cmid),
            )
        }
        transport.sent.clear()

        vm.retryChatMessage("home", cmids.last())
        vm.retryChatMessage("home", cmids.first())

        val (newest, oldest) = transport.sent.mapNotNull { it.chat_input }
        assertEquals("photo ${sends - 1}", newest.text)
        assertEquals("the newest image is re-attached", byteArrayOf((sends - 1).toByte()).toList(), newest.image_data?.toByteArray()?.toList())
        assertEquals("photo 0", oldest.text)
        assertNull("the oldest was let go", oldest.image_data)
    }

    @Test
    fun `loadOlderChat is no-op while EXHAUSTED`() {
        vm.setLoadOlderStateForTest("home", AppViewModel.LoadOlderState.EXHAUSTED)
        vm.loadOlderChat("home")
        // State must remain EXHAUSTED.
        assertEquals(AppViewModel.LoadOlderState.EXHAUSTED, vm.loadOlder.value["home"]?.state)
    }

    // -----------------------------------------------------------------------
    // sendAction — what actually reaches the transport
    // -----------------------------------------------------------------------

    @Test
    fun `sendAction sends the component id as action_id, not the tool name`() {
        val transport = attachRecordingTransport()
        seedTappableFace(appId = "diet-tracker", faceId = "today")

        vm.sendAction("add-btn", Action(tool = "add_entry"))

        val call = transport.invokeActions.single()
        assertEquals("add-btn", call.actionId)
        // The server's face registry indexes components; the same tool wired to
        // two controls is two taps and only the component id tells them apart.
        assertTrue("the tool name must not be the tap identity", call.actionId != "add_entry")
    }

    @Test
    fun `sendAction still names its face, its app and its resolved inputs`() {
        val transport = attachRecordingTransport()
        seedTappableFace(appId = "diet-tracker", faceId = "today", data = mapOf("kcal" to 420.0))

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
    fun `a tap states the app build the face was rendered from`() {
        val transport = attachRecordingTransport()
        seedTappableFace(appId = "diet-tracker", faceId = "today", generation = 7L)

        vm.sendAction("add-btn", Action(tool = "add_entry"))

        assertEquals(7L, transport.invokeActions.single().appBuild)
    }

    @Test
    fun `a tap on an unstamped face claims no build at all`() {
        // Absent is NOT the same as claiming 0: the server only checks a client
        // that makes a claim, and a face with no stamp has none to make.
        val transport = attachRecordingTransport()
        seedTappableFace(appId = "diet-tracker", faceId = "today", generation = null)

        vm.sendAction("add-btn", Action(tool = "add_entry"))

        assertNull(transport.invokeActions.single().appBuild)
    }

    @Test
    fun `taking the missing_inputs escalation re-sends the same tap with ask`() {
        val transport = attachRecordingTransport()
        seedTappableFace(appId = "diet-tracker", faceId = "today")
        vm.sendAction("add-btn", Action(tool = "add_entry", ask_agent = "How many calories?"))

        val notices = mutableListOf<TransientNotice>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.transientNotice.collect { notices.add(it) }
            }
        try {
            vm.handleUiActionResult(
                UiActionResult(
                    client_command_id = transport.invokeActions[0].clientCommandId,
                    status = UiActionStatus.UI_ACTION_STATUS_MISSING_INPUTS,
                    fields = listOf("kcal"),
                ),
            )
            // The author's own wording, not the field list, when they wrote one.
            assertEquals("How many calories?", notices.single().text)
            notices.single().action!!.invoke()
        } finally {
            job.cancel()
        }

        assertEquals(2, transport.invokeActions.size)
        val resend = transport.invokeActions[1]
        assertEquals("add-btn", resend.actionId)
        assertEquals(true, resend.ask)
        // A fresh command id: the server dedups on it, so a re-send that reused
        // the first one would be swallowed.
        assertTrue(resend.clientCommandId != transport.invokeActions[0].clientCommandId)
    }

    @Test
    fun `a re-send is refused once the user has swiped to another app`() {
        // `InvokeActionMsg` names only the face, so a re-send after a swipe
        // would run the remembered action against the app now on screen.
        val transport = attachRecordingTransport()
        seedTappableFace(appId = "diet-tracker", faceId = "today")
        vm.handleAppListForTest(
            AppListMsg(
                apps =
                listOf(
                    AppInfo(app_id = "diet-tracker", label = "Diet", icon = "restaurant", position = 0),
                    AppInfo(app_id = "budget", label = "Budget", icon = "payments", position = 1),
                ),
            ),
        )
        vm.sendAction("add-btn", Action(tool = "add_entry"))

        val notices = mutableListOf<TransientNotice>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.transientNotice.collect { notices.add(it) }
            }
        try {
            vm.handleUiActionResult(
                UiActionResult(
                    client_command_id = transport.invokeActions[0].clientCommandId,
                    status = UiActionStatus.UI_ACTION_STATUS_BUSY,
                ),
            )
            vm.switchApp(1)
            notices.single().action!!.invoke()
            assertTrue(
                "the refusal should say which app to go back to; got: ${notices.last().text}",
                notices.last().text.contains("diet-tracker"),
            )
        } finally {
            job.cancel()
        }

        assertEquals("the tap must not follow the user to another app", 1, transport.invokeActions.size)
    }

    @Test
    fun `a tap made offline is not queued, never replays, and tells the user`() {
        // Like the PWA: a tap names the build and the screen it was made on,
        // and a replay after an outage would run against whatever is there now.
        val queue = OfflineQueue(tmp.newFolder("files"))
        val transport = RecordingTransport()
        vm.attachForTest(transport, queue)
        seedTappableFace(appId = "diet-tracker", faceId = "today")
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.DISCONNECTED)

        val notices = mutableListOf<TransientNotice>()
        val job =
            CoroutineScope(Dispatchers.Unconfined).launch {
                vm.transientNotice.collect { notices.add(it) }
            }
        try {
            vm.sendAction("add-btn", Action(tool = "add_entry"))
            assertTrue("a tap must not be queued", queue.peek().isEmpty())
            assertTrue(
                "the user should be told the tap did not go; got: ${notices.map { it.text }}",
                notices.single().text.contains("offline"),
            )
        } finally {
            job.cancel()
        }

        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        vm.flushOfflineQueueForTest()
        assertTrue("nothing replays on reconnect", transport.invokeActions.isEmpty())
    }

    /** Install a transport that records instead of sending, and mark it CONNECTED. */
    private fun attachRecordingTransport(): RecordingTransport {
        val transport = RecordingTransport()
        vm.attachTransportForTest(transport)
        vm.setConnectionStateForTest(MoumantaiTransport.ConnectionState.CONNECTED)
        return transport
    }

    /** Seed one app with one face carrying a single tappable button. */
    private fun seedTappableFace(
        appId: String,
        faceId: String,
        data: Map<String, Any?> = emptyMap(),
        generation: Long? = 1L,
    ) {
        vm.handleAppListForTest(
            AppListMsg(apps = listOf(AppInfo(app_id = appId, label = appId, icon = "star", position = 0))),
        )
        vm.handleFaceListForTest(
            FaceListMsg(app_id = appId, faces = listOf(FaceInfo(face_id = faceId, label = faceId, position = 0))),
        )
        vm.handleFaceUpdateForTest(
            FaceUpdateMsg(
                scope = "app:$appId",
                app_id = appId,
                face_id = faceId,
                components = listOf(ComponentDef(id = "add-btn", button = ButtonComponent())),
                data_ = data,
                stamp = generation?.let { Stamp(epoch = 1L, generation = it, revision = 0L) },
            ),
        )
    }
}

/**
 * Records every tap instead of putting it on a socket. `MoumantaiTransport` is
 * the concrete type the ViewModel holds (Wear's equivalent seam is an
 * interface), so the fake subclasses it rather than implementing one.
 */
private class RecordingTransport : MoumantaiTransport() {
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

    val invokeActions = mutableListOf<InvokeActionCall>()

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
}

private fun AppViewModel.attachTransportForTest(t: MoumantaiTransport) {
    val field = AppViewModel::class.java.getDeclaredField("transport")
    field.isAccessible = true
    field.set(this, t)
}

// -- Test helpers: expose internal handlers without making them internal ------

private fun AppViewModel.handleAppListForTest(msg: AppListMsg) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleAppList", AppListMsg::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.handleFaceListForTest(msg: FaceListMsg) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleFaceList", FaceListMsg::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.handleFaceUpdateForTest(msg: FaceUpdateMsg) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleFaceUpdate", FaceUpdateMsg::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.handleNavigateForTest(msg: NavigateMsg) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleNavigate", NavigateMsg::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.setConnectionStateForTest(state: MoumantaiTransport.ConnectionState) {
    val field = AppViewModel::class.java.getDeclaredField("_connectionState")
    field.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val flow = field.get(this) as kotlinx.coroutines.flow.MutableStateFlow<MoumantaiTransport.ConnectionState>
    flow.value = state
}

private fun AppViewModel.lastSubscribedScopeForTest(): String? {
    val field = AppViewModel::class.java.getDeclaredField("lastSubscribedScope")
    field.isAccessible = true
    return field.get(this) as String?
}

private fun AppViewModel.handleTransportErrorForTest(err: ErrorMessage) {
    val method =
        AppViewModel::class.java.getDeclaredMethod(
            "handleTransportError",
            ErrorMessage::class.java,
        )
    method.isAccessible = true
    method.invoke(this, err)
}

private fun AppViewModel.handleUiActionEscalatedForTest(msg: UiActionEscalated) {
    val method =
        AppViewModel::class.java.getDeclaredMethod(
            "handleUiActionEscalated",
            UiActionEscalated::class.java,
        )
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.handleChatHistoryForTest(msg: ChatHistoryMsg) {
    val method =
        AppViewModel::class.java.getDeclaredMethod(
            "handleChatHistory",
            ChatHistoryMsg::class.java,
        )
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.setLoadOlderStateForTest(
    scope: String,
    state: AppViewModel.LoadOlderState,
) {
    val field = AppViewModel::class.java.getDeclaredField("_loadOlder")
    field.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val flow =
        field.get(this)
            as kotlinx.coroutines.flow.MutableStateFlow<Map<String, AppViewModel.LoadOlder>>
    // LoadOlder is a data class with three params: state, inflightGeneration, hasMore.
    val loClass =
        AppViewModel::class.java.declaredClasses
            .first { it.simpleName == "LoadOlder" }
    // The primary constructor has exactly these types (no default-param synthetic suffix).
    val ctor = loClass.declaredConstructors.first { it.parameterCount == 3 }
    ctor.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val lo = ctor.newInstance(state, null, true) as AppViewModel.LoadOlder
    flow.value = flow.value + (scope to lo)
}

/** Put a `fetch_older` in flight for [scope] under [generation]. */
private fun AppViewModel.setLoadOlderInflightForTest(
    scope: String,
    generation: Long,
) {
    setStampGenerationForTest(scope, generation)
    val field = AppViewModel::class.java.getDeclaredField("_loadOlder")
    field.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val flow =
        field.get(this)
            as kotlinx.coroutines.flow.MutableStateFlow<Map<String, AppViewModel.LoadOlder>>
    val lo =
        AppViewModel.LoadOlder(
            state = AppViewModel.LoadOlderState.LOADING,
            inflightGeneration = generation,
            hasMore = true,
        )
    flow.value = flow.value + (scope to lo)
}

/** Seed the scope's stamp so generation comparisons have something to read. */
private fun AppViewModel.setStampGenerationForTest(
    scope: String,
    generation: Long,
) {
    val field = AppViewModel::class.java.getDeclaredField("stampByScope")
    field.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val map = field.get(this) as MutableMap<String, Stamp>
    map[scope] = Stamp(epoch = 1L, generation = generation, revision = 0L)
}

/** The `before_seq` the next "load older" would send: the oldest seq the log holds. */
private fun AppViewModel.minSeqForTest(appId: String): Long? {
    val field = AppViewModel::class.java.getDeclaredField("seqByApp")
    field.isAccessible = true
    @Suppress("UNCHECKED_CAST")
    val map = field.get(this) as Map<String, Map<String, Long>>
    return map[appId]?.values?.minOrNull()
}

private fun AppViewModel.handleProjectionDeltaForTest(msg: ProjectionDelta) {
    val method = AppViewModel::class.java.getDeclaredMethod("handleProjectionDelta", ProjectionDelta::class.java)
    method.isAccessible = true
    method.invoke(this, msg)
}

private fun AppViewModel.handleProjectionSnapshotForTest(msg: ProjectionSnapshot) {
    val method =
        AppViewModel::class.java.getDeclaredMethod(
            "handleProjectionSnapshot",
            ProjectionSnapshot::class.java,
        )
    method.isAccessible = true
    method.invoke(this, msg)
}

private class CapturingTransport : MoumantaiTransport() {
    val sent = mutableListOf<ClientMessage>()

    override fun sendEnvelope(envelope: ClientMessage) {
        sent += envelope
    }
}

private fun AppViewModel.attachForTest(
    transport: MoumantaiTransport,
    queue: OfflineQueue?,
) {
    AppViewModel::class.java.getDeclaredField("transport").also {
        it.isAccessible = true
        it.set(this, transport)
    }
    AppViewModel::class.java.getDeclaredField("offlineQueue").also {
        it.isAccessible = true
        it.set(this, queue)
    }
}

private fun AppViewModel.flushOfflineQueueForTest() {
    val method = AppViewModel::class.java.getDeclaredMethod("flushOfflineQueue")
    method.isAccessible = true
    method.invoke(this)
}

private fun chatRows(seqs: LongRange) = seqs.map {
    ChatWindowEntry(id = "m$it", seq = it, role = ChatRole.CHAT_ROLE_USER, text = "m$it", created_at = "t")
}

private fun chatSnapshot(
    scope: String,
    conversationId: String,
    entries: List<ChatWindowEntry> = emptyList(),
    generation: Long = 2L,
    turnStatus: TurnStatus = TurnStatus.TURN_STATUS_UNSPECIFIED,
    hasMore: Boolean = false,
) = ProjectionSnapshot(
    stamp = Stamp(epoch = 7L, generation = generation, revision = 0L),
    resource = ResourceId(kind = ProjectionResourceKind.PROJECTION_RESOURCE_KIND_CHAT, scope = scope),
    chat = ChatSnapshot(
        entries = entries,
        through_seq = -1L,
        has_more = hasMore,
        turn_status = turnStatus,
        conversation_id = conversationId,
    ),
)

private fun AppViewModel.wireTransportCallbacksForTest(t: MoumantaiTransport) {
    val method = AppViewModel::class.java.getDeclaredMethod("wireTransportCallbacks", MoumantaiTransport::class.java)
    method.isAccessible = true
    method.invoke(this, t)
}
