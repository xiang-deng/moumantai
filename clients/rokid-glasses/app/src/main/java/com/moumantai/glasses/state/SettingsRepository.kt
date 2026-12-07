package com.moumantai.glasses.state

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.moumantai.glasses.BuildConfig
import kotlinx.coroutines.flow.first
import java.util.UUID

private val Context.glassesDataStore: DataStore<Preferences> by preferencesDataStore(name = "glasses_settings")

data class GlassesConfig(
    val serverUrl: String,
    val deviceId: String,
)

/**
 * Persists host WebSocket URL and stable per-device UUIDv4.
 *
 * The default URL comes from `BuildConfig.DEFAULT_HOST_URL` (override at build
 * time with `task rokid-glasses:build HOST=ws://<lan-ip>:3000`) and can also be
 * updated at runtime via ADB (`--es host_url`) or the foreground debug page
 * (`http://<glasses-ip>:8765`).
 */
class SettingsRepository(private val context: Context) {

    companion object {
        val DEFAULT_SERVER_URL: String = BuildConfig.DEFAULT_HOST_URL
        private val KEY_SERVER_URL = stringPreferencesKey("server_url")
        private val KEY_DEVICE_ID = stringPreferencesKey("device_id")
    }

    suspend fun loadOrInit(): GlassesConfig {
        val prefs = context.glassesDataStore.data.first()
        val existingId = prefs[KEY_DEVICE_ID]
        val deviceId = if (!existingId.isNullOrBlank()) {
            existingId
        } else {
            val fresh = UUID.randomUUID().toString()
            context.glassesDataStore.edit { it[KEY_DEVICE_ID] = fresh }
            fresh
        }
        val url = prefs[KEY_SERVER_URL]?.takeIf { it.isNotBlank() } ?: DEFAULT_SERVER_URL
        return GlassesConfig(serverUrl = url, deviceId = deviceId)
    }

    suspend fun saveServerUrl(url: String) {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) return
        context.glassesDataStore.edit { it[KEY_SERVER_URL] = trimmed }
    }
}
