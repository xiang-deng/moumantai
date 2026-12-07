package com.moumantai.glasses.hardware

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.sqrt

data class MicProbeResult(
    val sampleRate: Int,
    val totalSamples: Int,
    val peakAmplitude: Int,
    val rmsDb: Double,
    val durationMs: Long,
)

/**
 * Short on-demand 16 kHz mono PCM16 microphone probe.
 * Releases [AudioRecord] immediately after the sample window ends.
 */
object MicProbe {

    private const val TAG = "GlassesMic"
    private const val SAMPLE_RATE = 16_000

    @SuppressLint("MissingPermission")
    suspend fun recordSample(durationMs: Long = 2_000L): Result<MicProbeResult> = withContext(Dispatchers.IO) {
        runCatching {
            val minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            check(minBuf > 0) { "AudioRecord unsupported (minBuf=$minBuf)" }

            val recorder = AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                minBuf * 2,
            )
            check(recorder.state == AudioRecord.STATE_INITIALIZED) {
                recorder.release()
                "AudioRecord failed to initialize"
            }

            val chunk = ShortArray(1024)
            var totalSamples = 0
            var peak = 0
            var sumSq = 0.0
            val start = SystemClock.elapsedRealtime()

            try {
                recorder.startRecording()
                while (SystemClock.elapsedRealtime() - start < durationMs) {
                    val read = recorder.read(chunk, 0, chunk.size)
                    if (read > 0) {
                        totalSamples += read
                        for (i in 0 until read) {
                            val s = chunk[i].toInt()
                            val a = abs(s)
                            if (a > peak) peak = a
                            sumSq += s.toDouble() * s.toDouble()
                        }
                    }
                }
            } finally {
                runCatching { recorder.stop() }
                recorder.release()
            }

            val elapsed = SystemClock.elapsedRealtime() - start
            val rms = if (totalSamples > 0) sqrt(sumSq / totalSamples) else 0.0
            val rmsDb = if (rms > 1.0) 20.0 * log10(rms / 32768.0) else -96.0
            Log.i(TAG, "Mic probe: $totalSamples samples, peak=$peak, rms=${"%.1f".format(rmsDb)} dBFS")
            MicProbeResult(
                sampleRate = SAMPLE_RATE,
                totalSamples = totalSamples,
                peakAmplitude = peak,
                rmsDb = rmsDb,
                durationMs = elapsed,
            )
        }
    }
}
