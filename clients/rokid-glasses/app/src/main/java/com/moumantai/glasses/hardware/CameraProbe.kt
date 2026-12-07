package com.moumantai.glasses.hardware

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeout
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class CameraSnapshot(
    val cameraId: String,
    val width: Int,
    val height: Int,
    val jpegBytes: ByteArray,
    val elapsedMs: Long,
)

/**
 * Direct Camera2 single-shot probe for Rokid Glasses.
 *
 * Opens the camera on demand, captures one JPEG frame, and closes immediately
 * so the hardware white privacy LED turns off and battery draw stays minimal.
 */
object CameraProbe {

    private const val TAG = "GlassesCamera"

    @SuppressLint("MissingPermission")
    suspend fun captureSnapshot(
        context: Context,
        width: Int = 640,
        height: Int = 480,
        timeoutMs: Long = 8_000L,
    ): Result<CameraSnapshot> = runCatching {
        val startMs = SystemClock.elapsedRealtime()
        val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val cameraId = manager.cameraIdList.firstOrNull()
            ?: error("No Camera2 device found")

        val thread = HandlerThread("GlassesCameraProbe").apply { start() }
        val handler = Handler(thread.looper)
        var cameraDevice: CameraDevice? = null
        var session: CameraCaptureSession? = null
        val reader = ImageReader.newInstance(width, height, ImageFormat.JPEG, 2)

        try {
            withTimeout(timeoutMs) {
                cameraDevice = openCamera(manager, cameraId, handler)
                val device = checkNotNull(cameraDevice)

                val bytes = suspendCancellableCoroutine<ByteArray> { cont ->
                    reader.setOnImageAvailableListener(
                        { imgReader ->
                            val image = imgReader.acquireLatestImage() ?: return@setOnImageAvailableListener
                            try {
                                val buffer = image.planes[0].buffer
                                val out = ByteArray(buffer.remaining())
                                buffer.get(out)
                                if (cont.isActive) cont.resume(out)
                            } catch (e: Exception) {
                                if (cont.isActive) cont.resumeWithException(e)
                            } finally {
                                image.close()
                            }
                        },
                        handler,
                    )

                    @Suppress("DEPRECATION")
                    device.createCaptureSession(
                        listOf(reader.surface),
                        object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(s: CameraCaptureSession) {
                                session = s
                                try {
                                    val req = device.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE).apply {
                                        addTarget(reader.surface)
                                        set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                                        set(CaptureRequest.JPEG_QUALITY, 80.toByte())
                                    }
                                    s.capture(req.build(), null, handler)
                                } catch (e: Exception) {
                                    if (cont.isActive) cont.resumeWithException(e)
                                }
                            }

                            override fun onConfigureFailed(s: CameraCaptureSession) {
                                if (cont.isActive) {
                                    cont.resumeWithException(IllegalStateException("Camera2 session configure failed"))
                                }
                            }
                        },
                        handler,
                    )
                }

                val elapsed = SystemClock.elapsedRealtime() - startMs
                Log.i(TAG, "Captured ${bytes.size}B JPEG from camera $cameraId in ${elapsed}ms")
                CameraSnapshot(
                    cameraId = cameraId,
                    width = width,
                    height = height,
                    jpegBytes = bytes,
                    elapsedMs = elapsed,
                )
            }
        } finally {
            runCatching { session?.close() }
            runCatching { cameraDevice?.close() }
            runCatching { reader.close() }
            thread.quitSafely()
        }
    }

    @SuppressLint("MissingPermission")
    private suspend fun openCamera(
        manager: CameraManager,
        cameraId: String,
        handler: Handler,
    ): CameraDevice = suspendCancellableCoroutine { cont ->
        manager.openCamera(
            cameraId,
            object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    if (cont.isActive) cont.resume(camera) else camera.close()
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    if (cont.isActive) cont.resumeWithException(IllegalStateException("Camera disconnected"))
                }

                override fun onError(
                    camera: CameraDevice,
                    error: Int,
                ) {
                    camera.close()
                    if (cont.isActive) cont.resumeWithException(IllegalStateException("Camera error $error"))
                }
            },
            handler,
        )
    }
}
