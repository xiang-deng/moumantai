package com.moumantai.glasses.hardware

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Battery-safe continuous 16 kHz mono PCM16 push-to-talk audio streamer for Rokid Glasses.
 *
 * Emits ~160 ms chunks (5,120 bytes) via [onChunk] and enforces a hard [maxDurationMs]
 * safety timeout (default 8 seconds) so the microphone can never remain stuck on.
 * Always releases [AudioRecord] immediately on completion, [stop], or [cancel]
 * (wired directly into `Activity.onStop()`).
 */
class VoiceStreamer(
    private val maxDurationMs: Long = MAX_DURATION_MS,
) {

    companion object {
        private const val TAG = "GlassesVoice"
        const val SAMPLE_RATE = 16_000
        const val CHUNK_BYTES = 5_120 // 160 ms @ 16 kHz * 2 bytes/sample
        const val MAX_DURATION_MS = 8_000L
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()

    @Volatile private var running = false

    @Volatile private var sendFinalOnStop = false

    @Volatile private var activeRecorder: AudioRecord? = null

    @Volatile private var recordJob: Job? = null

    @Volatile private var timeoutJob: Job? = null

    val isRecording: Boolean
        get() = running

    /**
     * Start capturing 16 kHz mono PCM16 chunks.
     *
     * Returns `true` if capture started, or `false` if already running or permission/init failed
     * (in which case [onError] is invoked with a user-facing message).
     */
    @SuppressLint("MissingPermission")
    fun start(
        context: Context,
        onChunk: (pcm16: ByteArray, isFinal: Boolean) -> Unit,
        onElapsedMs: (Long) -> Unit = {},
        onComplete: (sentFinal: Boolean) -> Unit = {},
        onError: (String) -> Unit = {},
    ): Boolean {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            onError("RECORD_AUDIO permission required")
            return false
        }

        val recorder: AudioRecord
        synchronized(lock) {
            if (running || activeRecorder != null) return false
            val minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuf <= 0) {
                onError("Microphone unsupported on device")
                return false
            }
            val bufSize = maxOf(minBuf * 2, CHUNK_BYTES * 2)
            recorder = try {
                AudioRecord(
                    MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize,
                )
            } catch (e: SecurityException) {
                onError("RECORD_AUDIO permission denied")
                return false
            } catch (e: Exception) {
                onError("Mic init error: ${e.message ?: "unknown"}")
                return false
            }

            if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                runCatching { recorder.release() }
                onError("Microphone failed to initialize")
                return false
            }

            running = true
            sendFinalOnStop = false
            activeRecorder = recorder
        }

        // Hard watchdog timeout so even a stalled audio driver can never leave the mic open.
        timeoutJob?.cancel()
        timeoutJob = scope.launch {
            delay(maxDurationMs)
            if (running) {
                Log.i(TAG, "Hard ${maxDurationMs}ms PTT timeout reached; finalizing utterance")
                stop(sendFinal = true)
            }
        }

        recordJob = scope.launch {
            val buffer = ByteArray(CHUNK_BYTES)
            var sentFinal = false
            var failedMessage: String? = null
            val startMs = SystemClock.elapsedRealtime()

            try {
                val shouldStart = synchronized(lock) { running && activeRecorder === recorder }
                if (!shouldStart) return@launch

                recorder.startRecording()
                Log.i(TAG, "PTT voice streaming started (${SAMPLE_RATE}Hz, ${CHUNK_BYTES}B chunks)")

                while (running && isActive) {
                    val elapsed = SystemClock.elapsedRealtime() - startMs
                    onElapsedMs(elapsed)
                    if (elapsed >= maxDurationMs) {
                        sendFinalOnStop = true
                        running = false
                        break
                    }

                    val read = recorder.read(buffer, 0, buffer.size)
                    if (read > 0) {
                        val nowElapsed = SystemClock.elapsedRealtime() - startMs
                        onElapsedMs(nowElapsed)
                        val reachedLimit = nowElapsed >= maxDurationMs
                        if (!running && !sendFinalOnStop) {
                            // Cancelled mid-read: drop buffered audio cleanly.
                            break
                        }
                        val payload = buffer.copyOf(read)
                        if (reachedLimit) {
                            onChunk(payload, true)
                            sentFinal = true
                            sendFinalOnStop = false
                            running = false
                            break
                        } else if (!running && sendFinalOnStop) {
                            onChunk(payload, true)
                            sentFinal = true
                            sendFinalOnStop = false
                            break
                        } else {
                            onChunk(payload, false)
                        }
                    } else if (read < 0) {
                        if (running) {
                            failedMessage = "Mic read error ($read)"
                        }
                        break
                    }
                }

                if (failedMessage == null && sendFinalOnStop && !sentFinal) {
                    onChunk(ByteArray(0), true)
                    sentFinal = true
                }
            } catch (e: SecurityException) {
                failedMessage = "RECORD_AUDIO permission denied"
            } catch (e: Exception) {
                if (running) {
                    failedMessage = "Mic stream failed: ${e.message ?: "unknown"}"
                }
            } finally {
                timeoutJob?.cancel()
                timeoutJob = null
                synchronized(lock) {
                    running = false
                    sendFinalOnStop = false
                    if (activeRecorder === recorder) {
                        activeRecorder = null
                    }
                }
                runCatching { recorder.stop() }
                runCatching { recorder.release() }
                Log.i(TAG, "PTT voice streaming stopped (sentFinal=$sentFinal, error=$failedMessage)")

                val err = failedMessage
                if (err != null) {
                    onError(err)
                } else {
                    onComplete(sentFinal)
                }
            }
        }

        return true
    }

    /**
     * Immediately stops recording and releases [AudioRecord].
     * When [sendFinal] is true, flushes a final `isFinal = true` audio chunk to the callback.
     */
    fun stop(sendFinal: Boolean = true) {
        synchronized(lock) {
            if (!running) return
            sendFinalOnStop = sendFinal
            running = false
            // Calling stop() safely unblocks any in-flight AudioRecord.read(); release() runs in finally.
            runCatching { activeRecorder?.stop() }
        }
        timeoutJob?.cancel()
        timeoutJob = null
    }

    /** Immediately aborts recording without sending a final chunk and releases [AudioRecord]. */
    fun cancel() {
        stop(sendFinal = false)
    }
}
