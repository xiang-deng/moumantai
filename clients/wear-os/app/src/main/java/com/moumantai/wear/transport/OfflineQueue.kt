package com.moumantai.wear.transport

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.first
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import java.io.File

/**
 * Persistent FIFO queue for user-originated messages lost before the transport
 * delivered them. Mirrors Android's `OfflineQueue` in semantics but stores the
 * queue in Preferences DataStore (JSON list under a single key).
 *
 * Tighter cap than Android: 16 entries (watch storage/battery). Overflow drops the
 * oldest FIFO. Each item carries a stable [Item.clientMsgId] for server-side dedup
 * on replay.
 *
 * Chat text only. A tap is not queued: it names the screen and the app build it was
 * made on, and a replay after an outage would run against whatever is on screen
 * by then — the PWA drops an offline tap for the same reason. Voice is not queued
 * either: a voice row an older build persisted is dropped on read, and its
 * `offline-voice/` blobs are deleted on init.
 */
class OfflineQueue internal constructor(
    private val dataStore: DataStore<Preferences>,
    private val filesDir: File,
) {
    /** Production constructor — uses a DataStore rooted under this process's private files. */
    constructor(context: Context) : this(
        dataStore = context.offlineQueueDataStore,
        filesDir = context.applicationContext.filesDir,
    )

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    init {
        try {
            File(filesDir, LEGACY_VOICE_DIR_NAME).deleteRecursively()
        } catch (_: Throwable) { /* best-effort hygiene; never block startup */ }
    }

    @Serializable
    data class Item(
        /**
         * Layout this row was written by. 0 = the row predates the field, so it
         * is dropped on read.
         */
        val schemaVersion: Int = 0,
        /** Stable id across retries for server dedup (`clientMsgId`). */
        val clientMsgId: String,
        val scope: String,
        /** One of [KINDS]. */
        val kind: String,
        /** The message text. */
        val text: String? = null,
        /** Unix ms. */
        val enqueuedAt: Long,
        /** Conversation id at enqueue time. Sent as `originConversationId` on drain;
         *  the server rejects a replay whose conversation it has since moved on from
         *  (`STALE_CONVERSATION`), so a queued message cannot answer into a
         *  conversation that no longer exists. Null = no claim, never refused —
         *  which is also what items persisted before this field existed carry. */
        val originConversationId: String? = null,
    )

    // ------------------------------------------------------------------
    // Public API
    // ------------------------------------------------------------------

    /**
     * Enqueue a text message for later replay. [clientMsgId] MUST be stable
     * across retries — the server deduplicates on reconnect using it.
     */
    suspend fun enqueueText(
        scope: String,
        text: String,
        clientMsgId: String,
        originConversationId: String? = null,
    ): Item {
        val item = Item(
            schemaVersion = SCHEMA_VERSION,
            clientMsgId = clientMsgId,
            scope = scope,
            kind = "text",
            text = text,
            enqueuedAt = System.currentTimeMillis(),
            originConversationId = originConversationId,
        )
        update { list -> (list + item).trimToCap() }
        return item
    }

    /**
     * Drain queued items FIFO through [transport]; stop on first failure to preserve order.
     * Remaining items stay queued for the next connect. Items older than [EXPIRY_MS] are
     * dropped silently. No-op when the queue is empty.
     */
    suspend fun flushOnConnect(transport: Transport) {
        val snapshot = peek()
        if (snapshot.isEmpty()) return

        val remaining = snapshot.toMutableList()
        val now = System.currentTimeMillis()

        for (item in snapshot) {
            if (now - item.enqueuedAt > EXPIRY_MS) {
                remaining.remove(item)
                continue
            }
            val ok = try {
                send(transport, item)
            } catch (_: Throwable) {
                false
            }
            if (ok) {
                remaining.remove(item)
            } else {
                // Preserve order: stop on the first failure and retry on
                // the next connect.
                break
            }
        }

        update { remaining }
    }

    /** Snapshot for tests / settings UI. */
    suspend fun peek(): List<Item> {
        val raw = dataStore.data.first()[KEY_QUEUE] ?: return emptyList()
        return decode(raw)
    }

    /** Wipe the queue. */
    suspend fun clear() {
        dataStore.edit { it.remove(KEY_QUEUE) }
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    private fun send(transport: Transport, item: Item): Boolean {
        val text = item.text ?: return true // corrupt entry — drop
        // Pass the enqueue-time conv id through so the server can
        // reject drains whose conversation advanced during the
        // outage (`stale_conversation`).
        transport.sendChatInput(
            item.scope,
            text,
            clientMsgId = item.clientMsgId,
            originConversationId = item.originConversationId,
        )
        return true
    }

    private suspend fun update(transform: (List<Item>) -> List<Item>) {
        dataStore.edit { prefs ->
            val current = prefs[KEY_QUEUE]?.let { decode(it) } ?: emptyList()
            val next = transform(current)
            prefs[KEY_QUEUE] = encode(next)
        }
    }

    /**
     * Decode the persisted queue row by row.
     *
     * The whole payload used to go through one `decodeFromString<List<Item>>`
     * inside a single catch, so ONE malformed row silently discarded every
     * queued message. A row that will not decode, was written by an
     * incompatible [SCHEMA_VERSION], or is of a kind this build does not queue
     * (an `invoke_tool` tap or a voice note an older build persisted) is the
     * only thing dropped.
     */
    private fun decode(raw: String): List<Item> {
        val rows = try {
            json.parseToJsonElement(raw) as? JsonArray ?: return emptyList()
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

    private fun encode(list: List<Item>): String = json.encodeToString(list)

    /** Enforce [MAX_ITEMS], dropping oldest FIFO. */
    private fun List<Item>.trimToCap(): List<Item> = takeLast(MAX_ITEMS)

    companion object {
        /**
         * Layout of a persisted [Item]. Bump when a field's MEANING changes —
         * rows at any other version are dropped on read rather than replayed
         * against a client that would read them differently.
         */
        internal const val SCHEMA_VERSION = 2

        /** What this build queues and replays. */
        private val KINDS = setOf("text")

        /** Where builds that queued voice kept its PCM; deleted on init. */
        private const val LEGACY_VOICE_DIR_NAME = "offline-voice"

        /** Max total queued items. Tighter than Android's 20 — watch storage budget. */
        private const val MAX_ITEMS = 16

        /** Items older than 24h are dropped silently on drain. */
        private const val EXPIRY_MS = 24L * 60 * 60 * 1000

        private val KEY_QUEUE = stringPreferencesKey("offline_queue_v1")
    }
}

/**
 * DataStore dedicated to the offline queue. Separate from the settings DataStore
 * so their different write cadences don't contend on the same WAL file.
 */
val Context.offlineQueueDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "offline_queue",
)
