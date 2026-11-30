package com.moumantai.client.transport

import android.content.Context
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import java.io.File

/**
 * Persistent FIFO queue for user-originated messages that didn't make it
 * onto the wire before the socket dropped.
 *
 * Backing store is a single JSON file (`offline-queue.json`) in the app's
 * private files dir. Simpler than Room for our expected sizes: max 20 items;
 * an attached image lives in a separate blob file under `offline-image/`.
 *
 * Usage:
 *   queue.enqueueText(scope, text) when offline
 *   queue.drain { item -> send(item); return true }  on reconnect
 *
 * Items with a stable [clientMsgId] so the server can idempotency-dedup
 * on replay.
 *
 * Chat only. A tap is not queued: it names the screen and the app build it
 * was made on, and a replay after an outage would run against whatever is on
 * screen by then — the PWA drops an offline tap for the same reason. Voice is
 * not queued either: a voice row an older build persisted is dropped on read,
 * and its `offline-voice/` blobs are deleted on init.
 */
class OfflineQueue internal constructor(
    private val filesDir: File,
) {
    private val file = File(filesDir, FILE_NAME)
    private val imageDir = File(filesDir, IMAGE_DIR_NAME).also { it.mkdirs() }
    private val lock = Any()
    private val json =
        Json {
            ignoreUnknownKeys = true
            encodeDefaults = true
        }

    constructor(context: Context) : this(context.applicationContext.filesDir)

    init {
        // Defensive sweep: delete any blob file whose owning queue item is no
        // longer in the JSON (orphaned by a crashed write or older build).
        sweepOrphanBlobs()
    }

    @Serializable
    data class Item(
        /**
         * Layout this row was written by. 0 = the row predates the field, so it
         * is dropped on read.
         */
        val schemaVersion: Int = 0,
        /** Stable id across retries for server-side dedup (`clientMsgId`). */
        val clientMsgId: String,
        /** Target scope: 'home' or 'app:<appId>'. */
        val scope: String,
        /** One of [KINDS]. */
        val kind: String,
        /** The message text. */
        val text: String? = null,
        /** For an attached image: relative path under filesDir (e.g. `"offline-image/<uuid>.bin"`). */
        val imageBlobPath: String? = null,
        /** For an attached image: "image/jpeg" or "image/png". */
        val imageMimeType: String? = null,
        /** Unix ms. */
        val enqueuedAt: Long,
        /** Conv-id at enqueue time. Sent as `originConversationId`; the server rejects a replay whose conversation it has moved on from (`STALE_CONVERSATION`). Null = no claim, never refused. */
        val originConversationId: String? = null,
    )

    // ------------------------------------------------------------------
    // Public API
    // ------------------------------------------------------------------

    /**
     * Enqueue a chat input (text, image, or both). [clientMsgId] must match
     * the optimistic bubble so the server-echo reconciles to the existing row.
     * Image bytes are written to disk under [IMAGE_DIR_NAME]; deleted on drain.
     */
    fun enqueueChatInput(
        scope: String,
        text: String,
        clientMsgId: String,
        originConversationId: String? = null,
        imageBytes: ByteArray? = null,
        imageMimeType: String? = null,
    ): Item {
        var imageBlobPath: String? = null
        var mimeToStore: String? = null
        if (imageBytes != null && imageMimeType != null) {
            val blob = File(imageDir, "$clientMsgId.bin")
            try {
                blob.writeBytes(imageBytes)
                imageBlobPath = "$IMAGE_DIR_NAME/${blob.name}"
                mimeToStore = imageMimeType
            } catch (_: Throwable) {
                // Disk full / permissions — fall through and enqueue text-only.
            }
        }
        val item =
            Item(
                schemaVersion = SCHEMA_VERSION,
                clientMsgId = clientMsgId,
                scope = scope,
                kind = "text",
                text = text,
                imageBlobPath = imageBlobPath,
                imageMimeType = mimeToStore,
                enqueuedAt = System.currentTimeMillis(),
                originConversationId = originConversationId,
            )
        synchronized(lock) {
            val list = readAll().toMutableList()
            list += item
            trimAndWrite(list)
        }
        return item
    }

    /** Text-only convenience wrapper retained for test ergonomics. */
    fun enqueueText(
        scope: String,
        text: String,
        clientMsgId: String,
        originConversationId: String? = null,
    ): Item = enqueueChatInput(scope, text, clientMsgId, originConversationId, null, null)

    /**
     * Read the inline-image blob for a queued chat item, or null if missing
     * (the item carries no image or the file vanished between enqueue and drain).
     */
    fun readImageBlob(item: Item): ByteArray? {
        val rel = item.imageBlobPath ?: return null
        return try {
            File(filesDir, rel).readBytes()
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Drain queued items in FIFO order. The [send] callback must return true
     * if delivery succeeded; false keeps the item in the queue with a bumped
     * retry count. Stale items (> EXPIRY_MS) are silently dropped.
     */
    fun drain(send: (Item) -> Boolean) {
        val items = synchronized(lock) { readAll().toList() }
        val remaining = items.toMutableList()
        val now = System.currentTimeMillis()

        for (item in items) {
            if (now - item.enqueuedAt > EXPIRY_MS) {
                remaining.remove(item)
                deleteBlob(item)
                continue
            }
            val ok =
                try {
                    send(item)
                } catch (_: Throwable) {
                    false
                }
            if (ok) {
                remaining.remove(item)
                deleteBlob(item)
            } else {
                // Stop on first failure so order is preserved; retry later.
                break
            }
        }

        synchronized(lock) { trimAndWrite(remaining) }
    }

    /** For tests / settings UI. */
    fun peek(): List<Item> = synchronized(lock) { readAll() }

    fun clear() {
        synchronized(lock) {
            readAll().forEach { deleteBlob(it) }
            file.delete()
        }
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    /**
     * Decode the queue file row by row.
     *
     * The whole file used to go through one `decodeFromString<List<Item>>`
     * inside a single catch, so ONE malformed row silently discarded every
     * queued message. A row that will not decode, was written by an
     * incompatible [SCHEMA_VERSION], or is of a kind this build does not queue
     * (an `invoke_tool` tap or a voice note an older build persisted) is the
     * only thing dropped.
     */
    private fun readAll(): List<Item> {
        if (!file.exists()) return emptyList()
        val rows = try {
            json.parseToJsonElement(file.readText()) as? JsonArray ?: return emptyList()
        } catch (_: Throwable) {
            return emptyList()
        }
        return rows.mapNotNull { row ->
            try {
                json.decodeFromJsonElement(Item.serializer(), row)
                    .takeIf { it.schemaVersion == SCHEMA_VERSION && it.kind in KINDS }
            } catch (_: Throwable) {
                null
            }
        }
    }

    private fun trimAndWrite(list: List<Item>) {
        val bounded =
            if (list.size > MAX_ITEMS) {
                // Delete blobs of evicted items so `offline-image/` doesn't
                // leak when newer items push them out.
                val dropped = list.dropLast(MAX_ITEMS)
                dropped.forEach { deleteBlob(it) }
                list.takeLast(MAX_ITEMS)
            } else {
                list
            }
        try {
            file.writeText(json.encodeToString(bounded))
        } catch (_: Throwable) {
            // Disk full, permissions etc. — best effort; the queue is advisory.
        }
    }

    /** Delete the blob file this item references. Silent on missing/error. */
    private fun deleteBlob(item: Item) {
        item.imageBlobPath?.let {
            try {
                File(filesDir, it).delete()
            } catch (_: Throwable) {
            }
        }
    }

    /**
     * On init, delete every file in imageDir that no current queue Item
     * references, and the whole voice blob dir an older build wrote. Cheap
     * defense against blob leaks from crashed drains, killed enqueues, or
     * older builds.
     */
    private fun sweepOrphanBlobs() {
        try {
            File(filesDir, LEGACY_VOICE_DIR_NAME).deleteRecursively()
            val referenced = readAll().mapNotNullTo(HashSet()) { it.imageBlobPath }
            imageDir.listFiles()?.forEach { f ->
                if ("$IMAGE_DIR_NAME/${f.name}" !in referenced) {
                    try {
                        f.delete()
                    } catch (_: Throwable) {
                    }
                }
            }
        } catch (_: Throwable) {
            // Best-effort hygiene; never block startup on a failed sweep.
        }
    }

    companion object {
        /**
         * Layout of a persisted [Item]. Bump when a field's MEANING changes —
         * rows at any other version are dropped on read rather than replayed
         * against a client that would read them differently.
         */
        internal const val SCHEMA_VERSION = 2

        /** What this build queues and replays. */
        private val KINDS = setOf("text")

        private const val FILE_NAME = "offline-queue.json"
        private const val IMAGE_DIR_NAME = "offline-image"

        /** Where builds that queued voice kept its PCM; deleted on init. */
        private const val LEGACY_VOICE_DIR_NAME = "offline-voice"

        /** Max total queued items. Wear caps at 16 — phone is roomier. */
        private const val MAX_ITEMS = 20

        /** Items older than 24h are dropped silently on drain. */
        private const val EXPIRY_MS = 24L * 60 * 60 * 1000
    }
}
