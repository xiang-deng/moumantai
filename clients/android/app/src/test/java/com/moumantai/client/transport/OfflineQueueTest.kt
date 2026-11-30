package com.moumantai.client.transport

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * JVM unit tests for [OfflineQueue]. Uses the `internal` File-based
 * constructor; production code goes through the Context overload.
 *
 * Mirrors `clients/wear-os/.../OfflineQueueTest`. Keep both in sync.
 */
class OfflineQueueTest {
    @get:Rule val tmp = TemporaryFolder()

    private lateinit var filesDir: File

    private fun newQueue(): OfflineQueue {
        filesDir = tmp.newFolder("files")
        return OfflineQueue(filesDir)
    }

    @Test
    fun `enqueueText preserves caller-supplied clientMsgId verbatim`() {
        // Regression: an earlier Android implementation generated its own UUID
        // inside enqueueText, diverging from the optimistic chat bubble's
        // clientMsgId and producing duplicate rows on drain. This asserts the
        // caller's id round-trips through enqueue → peek → drain.
        val queue = newQueue()
        val supplied =
            listOf(
                "550e8400-e29b-41d4-a716-446655440000",
                "abc-123",
                "id/with-special_chars",
            )
        supplied.forEachIndexed { i, id ->
            queue.enqueueText("home", "msg-$i", clientMsgId = id)
        }

        val ids = queue.peek().map { it.clientMsgId }
        assertEquals(supplied, ids)
        assertNotEquals(supplied[0], supplied[1])
    }

    @Test
    fun `drain visits items in FIFO order and clears the queue on success`() {
        val queue = newQueue()
        repeat(5) { i ->
            queue.enqueueText("home", "msg-$i", clientMsgId = "cid-$i")
        }

        val seen = mutableListOf<String>()
        queue.drain { item ->
            seen += item.clientMsgId
            true
        }

        assertEquals(listOf("cid-0", "cid-1", "cid-2", "cid-3", "cid-4"), seen)
        assertTrue(queue.peek().isEmpty())
    }

    @Test
    fun `drain stops on first failure and preserves order for retry`() {
        val queue = newQueue()
        repeat(4) { i ->
            queue.enqueueText("home", "msg-$i", clientMsgId = "cid-$i")
        }

        val seen = mutableListOf<String>()
        queue.drain { item ->
            seen += item.clientMsgId
            // Fail on the third item — drain should stop, leaving cid-2..cid-3 queued.
            item.clientMsgId != "cid-2"
        }

        assertEquals(listOf("cid-0", "cid-1", "cid-2"), seen)
        val remaining = queue.peek().map { it.clientMsgId }
        assertEquals(listOf("cid-2", "cid-3"), remaining)
    }

    // -----------------------------------------------------------------------
    // Row-level decoding
    // -----------------------------------------------------------------------

    @Test
    fun `one malformed row does not wipe the rest of the queue`() {
        // Regression: the whole file was decoded as a single JSON array inside
        // one catch, so a single unparseable row silently dropped every queued
        // tap and message.
        val queue = newQueue()
        queue.enqueueText("home", "keep-me", clientMsgId = "cid-good")

        val file = File(filesDir, "offline-queue.json")
        val rows = file.readText().trim().removePrefix("[").removeSuffix("]")
        file.writeText("[$rows,{\"kind\":\"text\"}]")

        val items = OfflineQueue(filesDir).peek()
        assertEquals(1, items.size)
        assertEquals("cid-good", items[0].clientMsgId)
    }

    @Test
    fun `a row written by an older schema version is dropped`() {
        // A row's meaning is its schema version's; one written under another
        // layout is dropped on read rather than replayed as something else.
        val queue = newQueue()
        queue.enqueueText("home", "hello", clientMsgId = "cid-1")

        val file = File(filesDir, "offline-queue.json")
        file.writeText(
            file.readText().replace(
                "\"schemaVersion\":${OfflineQueue.SCHEMA_VERSION}",
                "\"schemaVersion\":1",
            ),
        )

        assertTrue("stale-schema rows must not be replayed", OfflineQueue(filesDir).peek().isEmpty())
    }

    @Test
    fun `a row at the current schema version survives a reopen`() {
        val queue = newQueue()
        queue.enqueueText("home", "hello", clientMsgId = "cid-1")

        val reopened = OfflineQueue(filesDir).peek()
        assertEquals(1, reopened.size)
        assertEquals("hello", reopened[0].text)
        assertEquals(OfflineQueue.SCHEMA_VERSION, reopened[0].schemaVersion)
    }

    @Test
    fun `a tap an older build queued is dropped on load, and the messages beside it are kept`() {
        // Taps are no longer queued. A row a previous build persisted for one
        // must neither replay nor crash the load.
        val queue = newQueue()
        queue.enqueueText("home", "keep-me", clientMsgId = "cid-good")

        val file = File(filesDir, "offline-queue.json")
        val rows = file.readText().trim().removePrefix("[").removeSuffix("]")
        val tap =
            "{\"schemaVersion\":${OfflineQueue.SCHEMA_VERSION},\"clientMsgId\":\"req-1\"," +
                "\"scope\":\"app:diet-tracker\",\"kind\":\"invoke_tool\",\"enqueuedAt\":${System.currentTimeMillis()}," +
                "\"actionId\":\"goal-btn\",\"argsJson\":\"{\\\"kcal\\\":2200}\",\"sourceFaceId\":\"goals\"}"
        file.writeText("[$tap,$rows]")

        val reopened = OfflineQueue(filesDir)
        assertEquals(listOf("cid-good"), reopened.peek().map { it.clientMsgId })
        val drained = mutableListOf<String>()
        reopened.drain { item ->
            drained += item.kind
            true
        }
        assertEquals(listOf("text"), drained)
    }

    @Test
    fun `a voice note an older build queued is dropped on load with its blob, and the messages beside it are kept`() {
        // Voice notes are no longer queued. The row and PCM blob a previous
        // build persisted for one must neither replay nor linger on disk.
        val queue = newQueue()
        queue.enqueueText("home", "keep-me", clientMsgId = "cid-good")

        val voiceDir = File(filesDir, "offline-voice").also { it.mkdirs() }
        File(voiceDir, "voice-1.pcm").writeBytes(ByteArray(8) { 0x42 })
        val file = File(filesDir, "offline-queue.json")
        val rows = file.readText().trim().removePrefix("[").removeSuffix("]")
        val voice =
            "{\"schemaVersion\":${OfflineQueue.SCHEMA_VERSION},\"clientMsgId\":\"voice-1\"," +
                "\"scope\":\"home\",\"kind\":\"voice\",\"voiceBlobPath\":\"offline-voice/voice-1.pcm\"," +
                "\"sampleRate\":16000,\"format\":\"pcm16\",\"enqueuedAt\":${System.currentTimeMillis()}}"
        file.writeText("[$voice,$rows]")

        val reopened = OfflineQueue(filesDir)
        assertEquals(listOf("cid-good"), reopened.peek().map { it.clientMsgId })
        assertFalse("the old voice blobs must be removed", voiceDir.exists())
        val drained = mutableListOf<String>()
        reopened.drain { item ->
            drained += item.kind
            true
        }
        assertEquals(listOf("text"), drained)
    }

    @Test
    fun `MAX_ITEMS overflow drops oldest entries and preserves the tail`() {
        val queue = newQueue()
        // MAX_ITEMS = 20 on Android. Push 25 → expect last 20 retained.
        repeat(25) { i ->
            queue.enqueueText("home", "msg-$i", clientMsgId = "cid-$i")
        }

        val items = queue.peek()
        assertEquals(20, items.size)
        // Oldest five evicted: cid-0..cid-4.
        assertEquals("cid-5", items.first().clientMsgId)
        assertEquals("cid-24", items.last().clientMsgId)
    }

    @Test
    fun `MAX_ITEMS overflow deletes image blobs of evicted items`() {
        // Regression: a prior `trimAndWrite` truncated without deleting the
        // blob files of evicted items, leaking disk over time.
        val queue = newQueue()
        val withImage =
            queue.enqueueChatInput(
                "home",
                "look",
                clientMsgId = "cid-image",
                imageBytes = ByteArray(8) { 0x42 },
                imageMimeType = "image/png",
            )
        val blobFile = File(filesDir, withImage.imageBlobPath!!)
        assertTrue("blob should exist after enqueueChatInput", blobFile.exists())

        // Push 24 text items so the image item gets evicted past the 20-cap.
        repeat(24) { i ->
            queue.enqueueText("home", "msg-$i", clientMsgId = "cid-$i")
        }

        assertTrue(
            "image item should be evicted from queue",
            queue.peek().none { it.clientMsgId == "cid-image" },
        )
        assertTrue(
            "evicted image blob should be deleted from disk",
            !blobFile.exists(),
        )
    }
}
