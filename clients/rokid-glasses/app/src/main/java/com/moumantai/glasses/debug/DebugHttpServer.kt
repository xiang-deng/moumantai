package com.moumantai.glasses.debug

import android.util.Log
import com.moumantai.glasses.state.GlassesUiState
import com.moumantai.glasses.state.HwActionItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder

/**
 * Minimal stdlib HTTP debug server for cable-free / ADB-free development.
 *
 * Battery rule: started ONLY in `Activity.onStart()` and closed immediately in
 * `Activity.onStop()`. Exposes:
 *  - `GET /`           : Live status, temple keycodes, camera preview, host URL form
 *  - `GET /photo.jpg`  : Latest Camera2 probe JPEG
 *  - `GET /screen.png` : Live PixelCopy PNG screenshot of the glasses HUD window
 *  - `GET /set-host?url=...` : Persist a new Moumantai host WebSocket URL and reconnect
 *  - `GET /trigger?action=camera|mic|reconnect` : Trigger a hardware probe from PC browser
 */
class DebugHttpServer(
    private val port: Int = DEFAULT_PORT,
    private val stateProvider: () -> GlassesUiState,
    private val photoProvider: () -> ByteArray?,
    private val screenPngProvider: () -> ByteArray? = { null },
    private val onSetHostUrl: (String) -> Unit,
    private val onTriggerHw: (HwActionItem) -> Unit,
) {

    companion object {
        private const val TAG = "GlassesDebugHttp"
        const val DEFAULT_PORT = 8765

        fun findLanIpv4(): String? = runCatching {
            NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
                .filter { it.isUp && !it.isLoopback }
                .flatMap { it.inetAddresses.toList() }
                .filterIsInstance<Inet4Address>()
                .firstOrNull { !it.isLoopbackAddress && !it.isLinkLocalAddress }
                ?.hostAddress
        }.getOrNull()
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile private var serverSocket: ServerSocket? = null
    private var acceptJob: Job? = null

    fun start() {
        if (serverSocket != null) return
        acceptJob = scope.launch {
            val socket = runCatching {
                ServerSocket(port).apply { reuseAddress = true }
            }.getOrElse { err ->
                Log.w(TAG, "Failed to bind debug HTTP on :$port: ${err.message}")
                return@launch
            }
            serverSocket = socket
            Log.i(TAG, "Debug HTTP listening on http://${findLanIpv4() ?: "0.0.0.0"}:$port")
            while (isActive && !socket.isClosed) {
                val client = runCatching { socket.accept() }.getOrNull() ?: break
                launch { handleClient(client) }
            }
        }
    }

    fun stop() {
        acceptJob?.cancel()
        acceptJob = null
        runCatching { serverSocket?.close() }
        serverSocket = null
    }

    private fun handleClient(socket: Socket) {
        socket.use { s ->
            s.soTimeout = 4_000
            val reader = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
            val requestLine = reader.readLine() ?: return
            // Drain headers
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
            }
            val parts = requestLine.split(" ")
            val target = parts.getOrNull(1) ?: "/"
            val path = target.substringBefore("?")
            val query = target.substringAfter("?", "")

            when (path) {
                "/photo.jpg" -> {
                    val jpg = photoProvider()
                    if (jpg != null) {
                        writeResponse(s, "200 OK", "image/jpeg", jpg)
                    } else {
                        writeResponse(s, "404 Not Found", "text/plain; charset=utf-8", "No photo captured yet".toByteArray())
                    }
                }
                "/screen.png" -> {
                    val png = screenPngProvider()
                    if (png != null) {
                        writeResponse(s, "200 OK", "image/png", png)
                    } else {
                        writeResponse(
                            s,
                            "503 Service Unavailable",
                            "text/plain; charset=utf-8",
                            "HUD window not attached".toByteArray(Charsets.UTF_8),
                        )
                    }
                }
                "/set-host" -> {
                    val rawUrl = parseQueryParam(query, "url")
                    if (!rawUrl.isNullOrBlank()) {
                        onSetHostUrl(rawUrl)
                    }
                    writeRedirect(s, "/")
                }
                "/trigger" -> {
                    when (parseQueryParam(query, "action")) {
                        "camera" -> onTriggerHw(HwActionItem.CAMERA_SNAP)
                        "mic" -> onTriggerHw(HwActionItem.MIC_TEST)
                        "reconnect" -> onTriggerHw(HwActionItem.RECONNECT)
                    }
                    writeRedirect(s, "/")
                }
                else -> {
                    val html = renderHtml(stateProvider(), photoProvider() != null)
                    writeResponse(s, "200 OK", "text/html; charset=utf-8", html.toByteArray(Charsets.UTF_8))
                }
            }
        }
    }

    private fun renderHtml(
        state: GlassesUiState,
        hasPhoto: Boolean,
    ): String {
        val eventsHtml = if (state.inputEvents.isEmpty()) {
            "<li><em>No key or swipe events recorded yet.</em></li>"
        } else {
            state.inputEvents.joinToString("\n") { ev ->
                "<li><code>${esc(ev.source)} ${esc(ev.label)}(${ev.code}) ${esc(ev.action)} &rarr; ${esc(ev.mapped.name)}</code></li>"
            }
        }
        val appsHtml = if (state.apps.isEmpty()) {
            "<li><em>None synced yet</em></li>"
        } else {
            state.apps.joinToString("\n") { app ->
                "<li><code>${esc(app.appId)}</code> — ${esc(app.label)}</li>"
            }
        }
        val photoSection = if (hasPhoto) {
            """<h3>Last Camera2 Capture</h3><img src="/photo.jpg?t=${System.currentTimeMillis()}" style="max-width:480px;border:1px solid #0f6"/>"""
        } else {
            ""
        }
        val t = state.telemetry
        val routeLabel = state.route.toString()
        return """
            <!doctype html>
            <html><head><meta charset="utf-8"><meta http-equiv="refresh" content="3">
            <title>Moumantai Rokid Glasses Debug</title>
            <style>
              body{background:#0b0f0c;color:#b8ffca;font-family:monospace;max-width:760px;margin:24px auto;padding:0 16px}
              h1,h2,h3{color:#00ff66} code{color:#d8ffe4}
              input,button{background:#122017;color:#00ff66;border:1px solid #00aa44;padding:6px 10px;font-family:monospace}
              a.btn{display:inline-block;margin-right:8px;padding:6px 10px;border:1px solid #00ff66;color:#00ff66;text-decoration:none}
              .box{border:1px solid #005522;padding:12px;margin:12px 0}
            </style></head><body>
            <h1>Moumantai Rokid Glasses Debug</h1>
            <div class="box">
              <div><b>Screen:</b> ${esc(routeLabel)} &nbsp; <b>Connection:</b> ${esc(state.connectionState.name)} ${state.pairingCode?.let { "(PAIRING CODE: <b>${esc(it)}</b>)" } ?: ""}</div>
              <div><b>Host URL:</b> <code>${esc(state.serverUrl)}</code></div>
              <div><b>Device ID:</b> <code>${esc(state.deviceId)}</code> &nbsp; <b>Session:</b> <code>${esc(state.sessionId ?: "-")}</code></div>
              <div><b>Display:</b> ${t.widthPx}x${t.heightPx} @ ${t.densityDpi}dpi &nbsp; <b>Battery:</b> ${t.batteryPct}% (${if (t.isCharging) "CHG" else "BAT"}) &nbsp; <b>RAM:</b> ${t.freeRamMb}/${t.totalRamMb} MB</div>
              <div><b>Camera:</b> ${esc(state.cameraStatus)} &nbsp; | &nbsp; <b>Mic:</b> ${esc(state.micStatus)}</div>
              ${state.lastError?.let { "<div style='color:#ff8080'><b>Error:</b> ${esc(it)}</div>" } ?: ""}
            </div>
            <form action="/set-host" method="get" class="box">
              <label>Host WS URL: <input name="url" size="36" value="${esc(state.serverUrl)}"></label>
              <button type="submit">Save &amp; Reconnect</button>
            </form>
            <div class="box">
              <a class="btn" href="/trigger?action=camera">Snap Camera2</a>
              <a class="btn" href="/trigger?action=mic">Test Mic (2s)</a>
              <a class="btn" href="/trigger?action=reconnect">Reconnect Host</a>
              <a class="btn" href="/screen.png" target="_blank">HUD Screenshot (/screen.png)</a>
            </div>
            <h3>Temple Input Events (newest first)</h3><ul>$eventsHtml</ul>
            <h3>Synced Mini-Apps</h3><ul>$appsHtml</ul>
            $photoSection
            </body></html>
        """.trimIndent()
    }

    private fun parseQueryParam(
        query: String,
        key: String,
    ): String? {
        if (query.isEmpty()) return null
        return query.split("&").firstNotNullOfOrNull { pair ->
            val k = pair.substringBefore("=")
            if (k == key && pair.contains("=")) {
                URLDecoder.decode(pair.substringAfter("="), "UTF-8")
            } else {
                null
            }
        }
    }

    private fun writeResponse(
        socket: Socket,
        status: String,
        contentType: String,
        body: ByteArray,
    ) {
        val header = buildString {
            append("HTTP/1.1 $status\r\n")
            append("Content-Type: $contentType\r\n")
            append("Content-Length: ${body.size}\r\n")
            append("Cache-Control: no-store\r\n")
            append("Connection: close\r\n\r\n")
        }
        val out = socket.getOutputStream()
        out.write(header.toByteArray(Charsets.US_ASCII))
        out.write(body)
        out.flush()
    }

    private fun writeRedirect(
        socket: Socket,
        location: String,
    ) {
        val header = "HTTP/1.1 302 Found\r\nLocation: $location\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        val out = socket.getOutputStream()
        out.write(header.toByteArray(Charsets.US_ASCII))
        out.flush()
    }

    private fun esc(s: String): String = s
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
}
