package com.moumantai.glasses.input

import android.view.KeyEvent

/**
 * 1D semantic HUD actions matching Rokid Glasses physical temple strip.
 *
 * Verified on physical YodaOS-Sprite firmware:
 *  - Single tap:     NOTIFICATION(83) + ENTER(66)
 *  - Forward swipe:  NOTIFICATION(83) + DPAD_RIGHT(22) + DPAD_DOWN(20)
 *  - Backward swipe: NOTIFICATION(83) + DPAD_LEFT(21)  + DPAD_UP(19)
 */
enum class HudAction {
    PREV,
    NEXT,
    SELECT,
    BACK,
    VOICE_DOWN,
    VOICE_UP,
    NONE,
}

/** Raw event record captured for the PC debug page (`:8765`) and logcat. */
data class InputEventRecord(
    val source: String,
    val label: String,
    val code: Int,
    val action: String,
    val mapped: HudAction,
    val timestampMs: Long,
)

/**
 * Stateful 1D key resolver that deduplicates Rokid's paired DPAD keycodes
 * (`DPAD_RIGHT + DPAD_DOWN` on one forward swipe; `DPAD_LEFT + DPAD_UP` on one
 * backward swipe) while still supporting single-axis emulator/keyboard DPAD keys.
 */
class TempleInputMapper(
    private val pairWindowMs: Long = 140L,
) {
    private var lastPrimaryKey: Int = -1
    private var lastPrimaryTimeMs: Long = -1L

    fun mapKey(
        keyCode: Int,
        action: Int,
        eventTimeMs: Long,
    ): HudAction {
        if (action == KeyEvent.ACTION_UP) {
            return when (keyCode) {
                KeyEvent.KEYCODE_VOICE_ASSIST,
                KeyEvent.KEYCODE_ASSIST,
                KeyEvent.KEYCODE_HEADSETHOOK,
                -> HudAction.VOICE_UP
                else -> HudAction.NONE
            }
        }
        if (action != KeyEvent.ACTION_DOWN) return HudAction.NONE

        // YodaOS emits KEYCODE_NOTIFICATION (83) as a temple touch-wake prefix before every tap/swipe.
        if (keyCode == KeyEvent.KEYCODE_NOTIFICATION) return HudAction.NONE

        // Deduplicate companion vertical DPAD emitted immediately after horizontal DPAD on one swipe.
        val delta = eventTimeMs - lastPrimaryTimeMs
        if (delta in 0..pairWindowMs) {
            if (keyCode == KeyEvent.KEYCODE_DPAD_DOWN && lastPrimaryKey == KeyEvent.KEYCODE_DPAD_RIGHT) {
                return HudAction.NONE
            }
            if (keyCode == KeyEvent.KEYCODE_DPAD_UP && lastPrimaryKey == KeyEvent.KEYCODE_DPAD_LEFT) {
                return HudAction.NONE
            }
        }

        return when (keyCode) {
            KeyEvent.KEYCODE_DPAD_RIGHT,
            KeyEvent.KEYCODE_NAVIGATE_NEXT,
            -> {
                lastPrimaryKey = keyCode
                lastPrimaryTimeMs = eventTimeMs
                HudAction.NEXT
            }

            KeyEvent.KEYCODE_DPAD_LEFT,
            KeyEvent.KEYCODE_NAVIGATE_PREVIOUS,
            -> {
                lastPrimaryKey = keyCode
                lastPrimaryTimeMs = eventTimeMs
                HudAction.PREV
            }

            KeyEvent.KEYCODE_DPAD_DOWN,
            KeyEvent.KEYCODE_VOLUME_DOWN,
            -> HudAction.NEXT

            KeyEvent.KEYCODE_DPAD_UP,
            KeyEvent.KEYCODE_VOLUME_UP,
            -> HudAction.PREV

            KeyEvent.KEYCODE_DPAD_CENTER,
            KeyEvent.KEYCODE_ENTER,
            KeyEvent.KEYCODE_NUMPAD_ENTER,
            KeyEvent.KEYCODE_SPACE,
            -> HudAction.SELECT

            KeyEvent.KEYCODE_BACK,
            KeyEvent.KEYCODE_ESCAPE,
            -> HudAction.BACK

            KeyEvent.KEYCODE_VOICE_ASSIST,
            KeyEvent.KEYCODE_ASSIST,
            KeyEvent.KEYCODE_HEADSETHOOK,
            -> HudAction.VOICE_DOWN

            else -> HudAction.NONE
        }
    }

    companion object {
        const val SWIPE_THRESHOLD_PX = 48f

        fun resolveTouchDelta(
            dx: Float,
            dy: Float,
        ): HudAction {
            val absX = kotlin.math.abs(dx)
            val absY = kotlin.math.abs(dy)
            if (absX < SWIPE_THRESHOLD_PX && absY < SWIPE_THRESHOLD_PX) {
                return HudAction.SELECT
            }
            return if (absX >= absY) {
                if (dx > 0f) HudAction.NEXT else HudAction.PREV
            } else {
                if (dy > 0f) HudAction.NEXT else HudAction.PREV
            }
        }
    }
}
