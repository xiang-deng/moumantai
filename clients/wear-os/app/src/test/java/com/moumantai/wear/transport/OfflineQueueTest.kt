package com.moumantai.wear.transport

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * JVM unit tests for [OfflineQueue].
 *
 * Uses a pure-JVM DataStore rooted under [TemporaryFolder] so the test
 * can run off-device. The transport is replaced with a [FakeTransport]
 * that records every call — we assert on those recordings rather than
 * on implementation details.
 */
class OfflineQueueTest {

    @get:Rule val tmp = TemporaryFolder()

    private lateinit var scope: CoroutineScope
    private lateinit var dataStore: DataStore<Preferences>
    private lateinit var queue: OfflineQueue
    private lateinit var filesDir: File

    @Before
    fun setUp() {
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val prefsFile = tmp.newFile("offline_queue.preferences_pb")
        dataStore = PreferenceDataStoreFactory.create(scope = scope) { prefsFile }
        filesDir = tmp.newFolder("files")
        queue = OfflineQueue(dataStore = dataStore, filesDir = filesDir)
    }

    @After
    fun tearDown() {
        scope.cancel()
    }

    @Test
    fun `flushOnConnect drains enqueued text items in FIFO order`() = runTest {
        val transport = FakeTransport()
        repeat(5) { i ->
            queue.enqueueText(
                scope = "home",
                text = "msg-$i",
                clientMsgId = "cid-$i",
            )
        }

        queue.flushOnConnect(transport)

        assertEquals(5, transport.chatInputs.size)
        transport.chatInputs.forEachIndexed { i, call ->
            assertEquals("msg-$i", call.text)
            assertEquals("cid-$i", call.clientMsgId)
            assertEquals("home", call.scope)
        }
        // Queue should be drained.
        assertTrue(queue.peek().isEmpty())
    }

    @Test
    fun `enqueue beyond cap drops oldest and preserves the last 16`() = runTest {
        val transport = FakeTransport()
        repeat(20) { i ->
            queue.enqueueText(
                scope = "home",
                text = "msg-$i",
                clientMsgId = "cid-$i",
            )
        }

        // Queue should hold exactly 16 entries.
        assertEquals(16, queue.peek().size)

        queue.flushOnConnect(transport)

        // Flush yields the last 16, i.e. msg-4..msg-19.
        assertEquals(16, transport.chatInputs.size)
        assertEquals("msg-4", transport.chatInputs.first().text)
        assertEquals("msg-19", transport.chatInputs.last().text)
    }

    @Test
    fun `originConversationId is preserved through enqueue and flush`() = runTest {
        // Stamp a conv id on enqueue; drain must pass it through verbatim
        // so the server can detect post-outage conversation advances.
        val transport = FakeTransport()
        queue.enqueueText(
            scope = "home",
            text = "pre-outage message",
            clientMsgId = "cid-a",
            originConversationId = "conv-archived",
        )
        queue.enqueueText(
            scope = "home",
            text = "fresh-field-omitted",
            clientMsgId = "cid-b",
            // no originConversationId — optional field, stays null
        )

        queue.flushOnConnect(transport)

        assertEquals("conv-archived", transport.chatInputs[0].originConversationId)
        assertEquals(null, transport.chatInputs[1].originConversationId)
    }

    @Test
    fun `one malformed row does not wipe the rest of the queue`() = runTest {
        // Regression: the whole payload was decoded as a single JSON array
        // inside one catch, so a single unparseable row silently dropped every
        // queued tap and message.
        queue.enqueueText("home", "keep-me", clientMsgId = "cid-good")
        corruptQueue { rows -> "[$rows,{\"kind\":\"text\"}]" }

        val items = queue.peek()
        assertEquals(1, items.size)
        assertEquals("cid-good", items[0].clientMsgId)
    }

    @Test
    fun `a row written by an older schema version is dropped`() = runTest {
        // A row's meaning is its schema version's; one written under another
        // layout is dropped on read rather than replayed as something else.
        queue.enqueueText("home", "hello", clientMsgId = "cid-1")
        corruptQueue { rows ->
            "[$rows]".replace(
                "\"schemaVersion\":${OfflineQueue.SCHEMA_VERSION}",
                "\"schemaVersion\":1",
            )
        }

        assertTrue("stale-schema rows must not be replayed", queue.peek().isEmpty())
    }

    @Test
    fun `a row at the current schema version survives a reload`() = runTest {
        queue.enqueueText("home", "hello", clientMsgId = "cid-1")

        val items = OfflineQueue(dataStore = dataStore, filesDir = filesDir).peek()
        assertEquals(1, items.size)
        assertEquals("hello", items[0].text)
        assertEquals(OfflineQueue.SCHEMA_VERSION, items[0].schemaVersion)
    }

    @Test
    fun `a tap an older build queued is dropped on load, and the messages beside it are kept`() = runTest {
        // Taps are no longer queued. A row a previous build persisted for one
        // must neither replay nor crash the load.
        val transport = FakeTransport()
        queue.enqueueText("home", "keep-me", clientMsgId = "cid-good")
        corruptQueue { rows ->
            "[{\"schemaVersion\":${OfflineQueue.SCHEMA_VERSION},\"clientMsgId\":\"req-1\"," +
                "\"scope\":\"app:diet-tracker\",\"kind\":\"invoke_tool\",\"enqueuedAt\":${System.currentTimeMillis()}," +
                "\"actionId\":\"goal-btn\",\"argsJson\":\"{\\\"kcal\\\":2200}\",\"sourceFaceId\":\"goals\"},$rows]"
        }

        assertEquals(listOf("cid-good"), queue.peek().map { it.clientMsgId })
        queue.flushOnConnect(transport)
        assertTrue("a queued tap must not replay", transport.invokeActions.isEmpty())
        assertEquals(listOf("keep-me"), transport.chatInputs.map { it.text })
    }

    @Test
    fun `a voice note an older build queued is dropped on load with its blob, and the messages beside it are kept`() = runTest {
        // Voice notes are no longer queued. The row and PCM blob a previous
        // build persisted for one must neither replay nor linger on disk.
        val transport = FakeTransport()
        queue.enqueueText("home", "keep-me", clientMsgId = "cid-good")
        val voiceDir = File(filesDir, "offline-voice").also { it.mkdirs() }
        File(voiceDir, "voice-1.pcm").writeBytes(ByteArray(8) { 0x42 })
        corruptQueue { rows ->
            "[{\"schemaVersion\":${OfflineQueue.SCHEMA_VERSION},\"clientMsgId\":\"voice-1\"," +
                "\"scope\":\"home\",\"kind\":\"voice\",\"voiceBlobPath\":\"offline-voice/voice-1.pcm\"," +
                "\"sampleRate\":16000,\"format\":\"pcm16\",\"enqueuedAt\":${System.currentTimeMillis()}},$rows]"
        }

        val reloaded = OfflineQueue(dataStore = dataStore, filesDir = filesDir)
        assertEquals(listOf("cid-good"), reloaded.peek().map { it.clientMsgId })
        assertFalse("the old voice blobs must be removed", voiceDir.exists())
        reloaded.flushOnConnect(transport)
        assertEquals(listOf("keep-me"), transport.chatInputs.map { it.text })
    }

    /**
     * Rewrite the persisted queue payload. [transform] receives the rows as
     * written, without the enclosing brackets, and returns the whole payload.
     */
    private suspend fun corruptQueue(transform: (String) -> String) {
        dataStore.edit { prefs ->
            val key = stringPreferencesKey("offline_queue_v1")
            val raw = prefs[key] ?: "[]"
            prefs[key] = transform(raw.trim().removePrefix("[").removeSuffix("]"))
        }
    }
}
