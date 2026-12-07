package com.moumantai.glasses

import com.moumantai.glasses.input.HudAction
import com.moumantai.glasses.renderer.GlassesFaceFlattener
import com.moumantai.glasses.renderer.HudItem
import com.moumantai.glasses.state.GlassesController
import com.moumantai.glasses.state.GlassesRoute
import com.moumantai.glasses.state.HwActionItem
import com.moumantai.glasses.transport.GlassesTransport
import com.moumantai.protocol.v1.Action
import com.moumantai.protocol.v1.AppInfo
import com.moumantai.protocol.v1.AppListMsg
import com.moumantai.protocol.v1.ButtonComponent
import com.moumantai.protocol.v1.CheckBoxComponent
import com.moumantai.protocol.v1.ChipComponent
import com.moumantai.protocol.v1.ColumnComponent
import com.moumantai.protocol.v1.ComponentDef
import com.moumantai.protocol.v1.DynamicBool
import com.moumantai.protocol.v1.DynamicString
import com.moumantai.protocol.v1.ErrorMessage
import com.moumantai.protocol.v1.FaceInfo
import com.moumantai.protocol.v1.FaceListMsg
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.ListChildren
import com.moumantai.protocol.v1.ListComponent
import com.moumantai.protocol.v1.RowComponent
import com.moumantai.protocol.v1.ScaffoldComponent
import com.moumantai.protocol.v1.ServerHello
import com.moumantai.protocol.v1.TopBarComponent
import com.moumantai.protocol.v1.UiActionResult
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private data class InvokedAction(
    val actionId: String,
    val args: Map<String, Any?>?,
    val faceId: String,
    val appId: String,
)

private data class SentChatInput(
    val scope: String,
    val text: String,
    val imageData: ByteArray?,
    val imageMimeType: String?,
    val clientMsgId: String,
)

private data class SentAudioChunk(
    val scope: String,
    val pcm16: ByteArray,
    val sampleRate: Int,
    val isFinal: Boolean,
    val clientMsgId: String?,
)

private class FakeGlassesTransport : GlassesTransport {
    override var onConnectionState: ((GlassesTransport.ConnectionState) -> Unit)? = null
    override var onPairingRequired: ((code: String) -> Unit)? = null
    override var onServerHello: ((ServerHello) -> Unit)? = null
    override var onAppList: ((AppListMsg) -> Unit)? = null
    override var onFaceList: ((FaceListMsg) -> Unit)? = null
    override var onFaceUpdate: ((FaceUpdateMsg) -> Unit)? = null
    override var onUiActionResult: ((UiActionResult) -> Unit)? = null
    override var onError: ((ErrorMessage) -> Unit)? = null

    override var sessionId: String? = null

    var connectCount = 0
    var disconnectCount = 0
    val viewedScopes = mutableListOf<String>()
    val invokedActions = mutableListOf<InvokedAction>()
    val sentChatInputs = mutableListOf<SentChatInput>()
    val sentAudioChunks = mutableListOf<SentAudioChunk>()

    override fun connect(
        serverUrl: String,
        deviceId: String,
        widthDp: Int,
        heightDp: Int,
    ) {
        connectCount++
        onConnectionState?.invoke(GlassesTransport.ConnectionState.CONNECTING)
    }

    override fun disconnect() {
        disconnectCount++
        onConnectionState?.invoke(GlassesTransport.ConnectionState.DISCONNECTED)
    }

    override fun sendViewing(scope: String) {
        viewedScopes.add(scope)
    }

    override fun sendInvokeAction(
        actionId: String,
        args: Map<String, Any?>?,
        sourceFaceId: String,
        clientCommandId: String,
        appId: String,
        appBuild: Long?,
    ) {
        invokedActions.add(InvokedAction(actionId, args, sourceFaceId, appId))
    }

    override fun sendChatInput(
        scope: String,
        text: String,
        imageData: ByteArray?,
        imageMimeType: String?,
        clientMsgId: String,
    ) {
        sentChatInputs.add(SentChatInput(scope, text, imageData, imageMimeType, clientMsgId))
    }

    override fun sendAudioChunk(
        scope: String,
        pcm16: ByteArray,
        sampleRate: Int,
        isFinal: Boolean,
        clientMsgId: String?,
    ) {
        sentAudioChunks.add(SentAudioChunk(scope, pcm16, sampleRate, isFinal, clientMsgId))
    }
}

class GlassesViewModelTest {

    @Test
    fun disconnectsImmediatelyOnBackgroundForBatteryDiscipline() {
        val fake = FakeGlassesTransport()
        val controller = GlassesController(fake)

        controller.configure("ws://192.168.1.50:3000", "00000000-0000-0000-0000-00000000ab12")
        assertEquals(0, fake.connectCount)

        controller.onForegroundChanged(true)
        assertEquals(1, fake.connectCount)

        controller.onForegroundChanged(false)
        assertEquals(1, fake.disconnectCount)
        assertEquals(GlassesTransport.ConnectionState.DISCONNECTED, controller.state.value.connectionState)
    }

    @Test
    fun tracksPairingAndClearsOnServerHello() {
        val fake = FakeGlassesTransport()
        val controller = GlassesController(fake)
        controller.configure("ws://192.168.1.50:3000", "00000000-0000-0000-0000-00000000ab12")
        controller.onForegroundChanged(true)

        fake.onPairingRequired?.invoke("AB12")
        assertEquals("AB12", controller.state.value.pairingCode)

        fake.onServerHello?.invoke(ServerHello(session_id = "sess-1"))
        assertNull(controller.state.value.pairingCode)
        assertEquals("sess-1", controller.state.value.sessionId)
        assertEquals(GlassesTransport.ConnectionState.CONNECTED, controller.state.value.connectionState)
    }

    @Test
    fun opensMiniAppFlattensListAndDispatchesResolvedAction() {
        val fake = FakeGlassesTransport()
        val controller = GlassesController(fake)

        fake.onAppList?.invoke(
            AppListMsg(
                apps = listOf(
                    AppInfo(app_id = "home", label = "Home"),
                    AppInfo(app_id = "todo", label = "Todo"),
                ),
            ),
        )
        fake.onFaceList?.invoke(
            FaceListMsg(
                app_id = "todo",
                faces = listOf(FaceInfo(face_id = "tasks", label = "Tasks")),
            ),
        )
        fake.onFaceUpdate?.invoke(
            FaceUpdateMsg(
                scope = "app:todo",
                app_id = "todo",
                face_id = "tasks",
                components = listOf(
                    ComponentDef(id = "root", scaffold = ScaffoldComponent(top_bar = "tb", body = "body")),
                    ComponentDef(id = "tb", top_bar = TopBarComponent(title = DynamicString(literal = "My Tasks"))),
                    ComponentDef(id = "body", column = ColumnComponent(children = listOf("task_list"))),
                    ComponentDef(
                        id = "task_list",
                        list = ListComponent(children = ListChildren(component_id = "task_cb", path = "/tasks")),
                    ),
                    ComponentDef(
                        id = "task_cb",
                        check_box = CheckBoxComponent(
                            label = DynamicString(path = "$.title"),
                            checked = DynamicBool(path = "$.done"),
                            action = Action(
                                tool = "toggle_task",
                                args = mapOf("id" to mapOf("path" to "$.id")),
                            ),
                        ),
                    ),
                ),
                data_ = mapOf(
                    "tasks" to listOf(
                        mapOf("id" to "t-1", "title" to "Buy milk", "done" to false),
                        mapOf("id" to "t-2", "title" to "Call mom", "done" to true),
                    ),
                ),
            ),
        )

        // User mini-app ("todo") sorts ahead of "home" in the Launcher.
        assertEquals("todo", controller.state.value.apps.first().appId)

        // Tap first card -> opens Todo AppHud content-first (0 swipes to act: 0=Buy milk, 1=Call mom, 2=Mic).
        controller.applyAction(HudAction.SELECT)
        assertEquals(GlassesRoute.AppHud("todo"), controller.state.value.route)
        assertEquals("My Tasks", controller.state.value.activeFaceLabel)
        assertFalse(controller.state.value.hasTopSnap)
        assertNull(controller.state.value.snapFocusIndex)
        assertEquals(0, controller.state.value.firstContentFocusIndex)
        assertEquals(2, controller.state.value.contentFocusEnd)
        assertEquals(2, controller.state.value.micFocusIndex)
        assertNull(controller.state.value.faceSwitcherFocusIndex)
        assertEquals(0, controller.state.value.appFocusIndex)

        // Tap focused checkbox -> sends InvokeActionMsg with resolved itemScope id = "t-1".
        controller.applyAction(HudAction.SELECT)
        assertEquals(1, fake.invokedActions.size)
        assertEquals("task_cb", fake.invokedActions.first().actionId)
        assertEquals("t-1", fake.invokedActions.first().args?.get("id"))

        // Swipe NEXT to second task (1) and footer Mic (2), then BACK (double-tap ENTER) returns to Launcher.
        controller.applyAction(HudAction.NEXT)
        assertEquals(1, controller.state.value.appFocusIndex)
        controller.applyAction(HudAction.NEXT)
        assertEquals(2, controller.state.value.appFocusIndex)
        controller.applyAction(HudAction.BACK)
        assertEquals(GlassesRoute.Launcher, controller.state.value.route)
    }

    @Test
    fun opensToolsFromLastLauncherSlot() {
        val fake = FakeGlassesTransport()
        val triggered = mutableListOf<HwActionItem>()
        val controller = GlassesController(fake, onHwActionRequested = { triggered.add(it) })

        fake.onAppList?.invoke(AppListMsg(apps = listOf(AppInfo(app_id = "todo", label = "Todo"))))
        controller.applyAction(HudAction.NEXT) // focus Tools (index 1)
        controller.applyAction(HudAction.SELECT)
        assertEquals(GlassesRoute.Tools, controller.state.value.route)

        controller.applyAction(HudAction.SELECT) // default focus 1 = CAMERA_SNAP
        assertTrue(triggered.contains(HwActionItem.CAMERA_SNAP))
    }

    @Test
    fun keepsButtonAndChipRowsHorizontalInSingleActionStrip() {
        val face = FaceUpdateMsg(
            scope = "app:spend",
            app_id = "spend",
            face_id = "quick",
            components = listOf(
                ComponentDef(id = "root", row = RowComponent(children = listOf("c1", "c2", "b1"))),
                ComponentDef(id = "c1", chip = ChipComponent(label = DynamicString(literal = "All"), action = Action(tool = "filter"))),
                ComponentDef(id = "c2", chip = ChipComponent(label = DynamicString(literal = "Today"), action = Action(tool = "filter"))),
                ComponentDef(id = "b1", button = ButtonComponent(text = DynamicString(literal = "+$5"), action = Action(tool = "add"))),
            ),
        )
        val flattened = GlassesFaceFlattener.flatten(face, firstFocusIndex = 1)
        assertEquals(1, flattened.items.size)
        val strip = flattened.items.first() as HudItem.ActionStrip
        assertEquals(listOf("All", "Today", "+$5"), strip.buttons.map { it.label })
        assertEquals(3, flattened.focusCount)
        assertEquals("b1", flattened.actionForFocus(3)?.componentId)
        assertEquals(0, flattened.lazyIndexForFocus(3))
    }

    @Test
    fun fieldLensOpensOnSnapAndDispatchesMultimodalChatInput() {
        val fake = FakeGlassesTransport()
        val snapRequests = mutableListOf<String>()
        val controller = GlassesController(
            transport = fake,
            onSnapToActiveApp = { appId -> snapRequests.add(appId) },
        )

        fake.onAppList?.invoke(
            AppListMsg(
                apps = listOf(
                    AppInfo(app_id = "field-lens", label = "Field Lens"),
                    AppInfo(app_id = "agent-deck", label = "Agent Deck"),
                ),
            ),
        )
        fake.onFaceList?.invoke(
            FaceListMsg(
                app_id = "field-lens",
                faces = listOf(FaceInfo(face_id = "hud", label = "Field Lens")),
            ),
        )
        fake.onFaceUpdate?.invoke(
            FaceUpdateMsg(
                scope = "app:field-lens",
                app_id = "field-lens",
                face_id = "hud",
                components = listOf(
                    ComponentDef(id = "root", column = ColumnComponent(children = listOf("b1"))),
                    ComponentDef(id = "b1", button = ButtonComponent(text = DynamicString(literal = "Save"), action = Action(tool = "save"))),
                ),
            ),
        )

        // Opening field-lens focuses [Snap POV] at slot 0, content at 1, footer Mic at 2.
        controller.applyAction(HudAction.SELECT)
        assertEquals(GlassesRoute.AppHud("field-lens"), controller.state.value.route)
        assertTrue(controller.state.value.hasTopSnap)
        assertEquals(0, controller.state.value.snapFocusIndex)
        assertEquals(1, controller.state.value.firstContentFocusIndex)
        assertEquals(2, controller.state.value.micFocusIndex)
        assertEquals(0, controller.state.value.appFocusIndex)

        // Single tap starts snapping and sets transient hudNotice.
        controller.applyAction(HudAction.SELECT)
        assertEquals(listOf("field-lens"), snapRequests)
        assertTrue(controller.state.value.isSnapping)
        assertEquals("Snapping…", controller.state.value.hudNotice)

        // Captured JPEG dispatches ChatInput to `app:field-lens` with smart Field Lens prompt.
        val fakeJpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02)
        controller.onSnapCaptured("field-lens", fakeJpeg)
        assertFalse(controller.state.value.isSnapping)
        assertEquals("Photo sent ✓", controller.state.value.hudNotice)
        assertEquals(1, fake.sentChatInputs.size)
        val sent = fake.sentChatInputs.first()
        assertEquals("app:field-lens", sent.scope)
        assertEquals(GlassesController.defaultSnapPrompt("field-lens"), sent.text)
        assertArrayEquals(fakeJpeg, sent.imageData)
        assertEquals("image/jpeg", sent.imageMimeType)

        // Fallback prompt for other apps and error status handling.
        controller.onSnapCaptured("agent-deck", fakeJpeg)
        assertEquals("app:agent-deck", fake.sentChatInputs[1].scope)
        assertEquals("Analyze this POV photo in the context of this app.", fake.sentChatInputs[1].text)

        controller.onSnapFailed("CAMERA permission denied")
        assertFalse(controller.state.value.isSnapping)
        assertEquals("Snap failed: CAMERA permission denied", controller.state.value.hudNotice)
    }

    @Test
    fun voicePttStreamsChunksAndStopsWithFinalOnTapAnywhere() {
        val fake = FakeGlassesTransport()
        val pttEvents = mutableListOf<Pair<String, Boolean>>()
        val controller = GlassesController(
            transport = fake,
            onToggleVoicePtt = { appId, start -> pttEvents.add(appId to start) },
        )

        fake.onAppList?.invoke(AppListMsg(apps = listOf(AppInfo(app_id = "agent-deck", label = "Agent Deck"))))
        fake.onFaceList?.invoke(
            FaceListMsg(
                app_id = "agent-deck",
                faces = listOf(FaceInfo(face_id = "sessions", label = "Sessions")),
            ),
        )
        fake.onFaceUpdate?.invoke(
            FaceUpdateMsg(
                scope = "app:agent-deck",
                app_id = "agent-deck",
                face_id = "sessions",
                components = listOf(
                    ComponentDef(id = "root", column = ColumnComponent(children = listOf("allow_btn"))),
                    ComponentDef(id = "allow_btn", button = ButtonComponent(text = DynamicString(literal = "Allow"), action = Action(tool = "allow"))),
                ),
            ),
        )

        // Opens agent-deck content-first: Allow=0, footer Mic=1.
        controller.applyAction(HudAction.SELECT)
        assertEquals(GlassesRoute.AppHud("agent-deck"), controller.state.value.route)
        assertEquals(0, controller.state.value.firstContentFocusIndex)
        assertEquals(0, controller.state.value.appFocusIndex)
        assertEquals(1, controller.state.value.micFocusIndex)

        // Swipe NEXT to footer [Mic] (slot 1) and tap -> starts PTT voice recording.
        controller.applyAction(HudAction.NEXT)
        assertEquals(controller.state.value.micFocusIndex, controller.state.value.appFocusIndex)
        controller.applyAction(HudAction.SELECT)

        assertTrue(controller.state.value.isRecordingVoice)
        assertEquals("● Listening… Tap to send", controller.state.value.hudNotice)
        assertEquals(listOf("agent-deck" to true), pttEvents)

        // Stream an audio chunk while elapsed timer updates.
        controller.onVoiceElapsed(1_250L)
        assertEquals(1_250L, controller.state.value.voiceElapsedMs)
        val chunk1 = ByteArray(5_120) { 0x11 }
        controller.onVoiceChunk(chunk1, isFinal = false)
        assertEquals(1, fake.sentAudioChunks.size)
        assertEquals("app:agent-deck", fake.sentAudioChunks.first().scope)
        assertEquals(16_000, fake.sentAudioChunks.first().sampleRate)
        assertFalse(fake.sentAudioChunks.first().isFinal)
        val msgId = fake.sentAudioChunks.first().clientMsgId
        assertNotNull(msgId)

        // Move focus back to slot 0 (Allow) and tap ENTER anywhere -> stops & sends voice instead of invoking Allow!
        controller.applyAction(HudAction.PREV)
        assertEquals(0, controller.state.value.appFocusIndex)
        controller.applyAction(HudAction.SELECT)
        assertTrue(fake.invokedActions.isEmpty())
        assertEquals(GlassesRoute.AppHud("agent-deck"), controller.state.value.route)
        assertEquals(listOf("agent-deck" to true, "agent-deck" to false), pttEvents)

        // Final audio chunk arrives -> completes recording with matching clientMsgId & notice.
        controller.onVoiceChunk(ByteArray(0), isFinal = true)
        assertEquals(2, fake.sentAudioChunks.size)
        assertTrue(fake.sentAudioChunks[1].isFinal)
        assertEquals(msgId, fake.sentAudioChunks[1].clientMsgId)
        assertFalse(controller.state.value.isRecordingVoice)
        assertEquals(0L, controller.state.value.voiceElapsedMs)
        assertEquals("Voice sent ✓", controller.state.value.hudNotice)
    }

    @Test
    fun voicePttCancelsCleanlyOnBackAndBackground() {
        val fake = FakeGlassesTransport()
        var cancelCount = 0
        val controller = GlassesController(
            transport = fake,
            onCancelVoicePtt = { cancelCount++ },
        )
        controller.configure("ws://192.168.1.50:3000", "00000000-0000-0000-0000-00000000ab12")
        controller.onForegroundChanged(true)
        fake.onAppList?.invoke(AppListMsg(apps = listOf(AppInfo(app_id = "market-pulse", label = "Market Pulse"))))

        // Open market-pulse and start recording via footer Mic slot.
        controller.applyAction(HudAction.SELECT)
        controller.selectAppFocusIndex(controller.state.value.micFocusIndex)
        assertTrue(controller.state.value.isRecordingVoice)

        // First BACK cancels recording cleanly while staying in AppHud; late stray chunks are dropped.
        controller.applyAction(HudAction.BACK)
        assertEquals(1, cancelCount)
        assertFalse(controller.state.value.isRecordingVoice)
        assertEquals(GlassesRoute.AppHud("market-pulse"), controller.state.value.route)
        assertNull(controller.state.value.hudNotice)
        controller.onVoiceChunk(ByteArray(32), isFinal = true)
        assertTrue(fake.sentAudioChunks.isEmpty())

        // Second BACK on Face 0 exits to Launcher.
        controller.applyAction(HudAction.BACK)
        assertEquals(GlassesRoute.Launcher, controller.state.value.route)

        // Re-open market-pulse, start voice PTT, then background (Activity.onStop) -> cancels cleanly & disconnects.
        controller.applyAction(HudAction.SELECT)
        controller.selectAppFocusIndex(controller.state.value.micFocusIndex)
        assertTrue(controller.state.value.isRecordingVoice)

        controller.onForegroundChanged(false)
        assertEquals(2, cancelCount)
        assertFalse(controller.state.value.isRecordingVoice)
        assertEquals(1, fake.disconnectCount)
        assertTrue(fake.sentAudioChunks.isEmpty())
    }

    @Test
    fun twoLevelListDetailBackAndServerFaceSwitchWorkCleanly() {
        val fake = FakeGlassesTransport()
        val voiceToggles = mutableListOf<Pair<String, Boolean>>()
        val controller = GlassesController(
            transport = fake,
            onToggleVoicePtt = { appId, start -> voiceToggles.add(appId to start) },
        )

        fake.onAppList?.invoke(AppListMsg(apps = listOf(AppInfo(app_id = "market-pulse", label = "Market Pulse"))))
        fake.onFaceList?.invoke(
            FaceListMsg(
                app_id = "market-pulse",
                faces = listOf(
                    FaceInfo(face_id = "markets", label = "Markets"),
                    FaceInfo(face_id = "ticker", label = "Ticker"),
                ),
            ),
        )
        fake.onFaceUpdate?.invoke(
            FaceUpdateMsg(
                scope = "app:market-pulse",
                app_id = "market-pulse",
                face_id = "markets",
                components = listOf(
                    ComponentDef(id = "root", column = ColumnComponent(children = listOf("btc_btn"))),
                    ComponentDef(id = "btc_btn", button = ButtonComponent(text = DynamicString(literal = "BTC"), action = Action(tool = "view_ticker"))),
                ),
            ),
        )

        // Open Market Pulse: content-first focus -> BTC=0, footer Mic=1, footer Views=2.
        controller.applyAction(HudAction.SELECT)
        val s = controller.state.value
        assertFalse(s.hasTopSnap)
        assertNull(s.snapFocusIndex)
        assertEquals(0, s.firstContentFocusIndex)
        assertEquals(1, s.contentFocusEnd)
        assertEquals(1, s.micFocusIndex)
        assertEquals(2, s.faceSwitcherFocusIndex)
        assertEquals(0, s.appFocusIndex)
        assertEquals(0, s.activeFaceIndex)

        // Server pushes detail FaceUpdateMsg ("ticker") -> switches activeFaceIndex to 1 and focuses detail slot 0.
        fake.onFaceUpdate?.invoke(
            FaceUpdateMsg(
                scope = "app:market-pulse",
                app_id = "market-pulse",
                face_id = "ticker",
                components = listOf(
                    ComponentDef(id = "root", column = ColumnComponent(children = listOf("alert_btn"))),
                    ComponentDef(id = "alert_btn", button = ButtonComponent(text = DynamicString(literal = "Set Alert"), action = Action(tool = "set_alert"))),
                ),
            ),
        )
        assertEquals(1, controller.state.value.activeFaceIndex)
        assertEquals("Ticker", controller.state.value.activeFaceLabel)
        assertEquals(0, controller.state.value.appFocusIndex)

        // First BACK (double-tap ENTER) from Detail face pops back to Face 0 ("Markets") at focus 0.
        controller.applyAction(HudAction.BACK)
        assertEquals(GlassesRoute.AppHud("market-pulse"), controller.state.value.route)
        assertEquals(0, controller.state.value.activeFaceIndex)
        assertEquals("Markets", controller.state.value.activeFaceLabel)
        assertEquals(0, controller.state.value.appFocusIndex)

        // Footer Views switcher (slot 2) cycles forward to Face 1 ("Ticker").
        controller.selectAppFocusIndex(2)
        assertEquals(1, controller.state.value.activeFaceIndex)
        assertEquals(0, controller.state.value.appFocusIndex)

        // First BACK returns to Face 0; second BACK returns to Launcher.
        controller.applyAction(HudAction.BACK)
        assertEquals(0, controller.state.value.activeFaceIndex)
        controller.applyAction(HudAction.BACK)
        assertEquals(GlassesRoute.Launcher, controller.state.value.route)

        // Re-open and tap footer Mic (slot 1) to verify voice hook.
        controller.applyAction(HudAction.SELECT)
        controller.selectAppFocusIndex(1)
        assertEquals(listOf("market-pulse" to true), voiceToggles)
    }
}
