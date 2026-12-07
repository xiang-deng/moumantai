package com.moumantai.glasses

import android.view.KeyEvent
import com.moumantai.glasses.input.HudAction
import com.moumantai.glasses.input.TempleInputMapper
import org.junit.Assert.assertEquals
import org.junit.Test

class TempleInputTest {

    @Test
    fun deduplicatesRokidPairedSwipeKeys() {
        val mapper = TempleInputMapper(pairWindowMs = 140L)

        // Forward swipe on physical Rokid firmware: NOTIFICATION -> DPAD_RIGHT -> DPAD_DOWN
        assertEquals(HudAction.NONE, mapper.mapKey(KeyEvent.KEYCODE_NOTIFICATION, KeyEvent.ACTION_DOWN, 1000L))
        assertEquals(HudAction.NEXT, mapper.mapKey(KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.ACTION_DOWN, 1005L))
        assertEquals(HudAction.NONE, mapper.mapKey(KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.ACTION_DOWN, 1012L))

        // Backward swipe on physical Rokid firmware: NOTIFICATION -> DPAD_LEFT -> DPAD_UP
        assertEquals(HudAction.NONE, mapper.mapKey(KeyEvent.KEYCODE_NOTIFICATION, KeyEvent.ACTION_DOWN, 1300L))
        assertEquals(HudAction.PREV, mapper.mapKey(KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.ACTION_DOWN, 1304L))
        assertEquals(HudAction.NONE, mapper.mapKey(KeyEvent.KEYCODE_DPAD_UP, KeyEvent.ACTION_DOWN, 1310L))

        // Tap on physical Rokid firmware: NOTIFICATION -> ENTER
        assertEquals(HudAction.NONE, mapper.mapKey(KeyEvent.KEYCODE_NOTIFICATION, KeyEvent.ACTION_DOWN, 1600L))
        assertEquals(HudAction.SELECT, mapper.mapKey(KeyEvent.KEYCODE_ENTER, KeyEvent.ACTION_DOWN, 1605L))
    }

    @Test
    fun supportsStandaloneEmulatorKeysOutsidePairWindow() {
        val mapper = TempleInputMapper(pairWindowMs = 140L)
        assertEquals(HudAction.NEXT, mapper.mapKey(KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.ACTION_DOWN, 100L))
        assertEquals(HudAction.PREV, mapper.mapKey(KeyEvent.KEYCODE_DPAD_UP, KeyEvent.ACTION_DOWN, 300L))
        assertEquals(HudAction.BACK, mapper.mapKey(KeyEvent.KEYCODE_BACK, KeyEvent.ACTION_DOWN, 500L))
    }

    @Test
    fun classifiesTouchpadSwipesAndTaps() {
        assertEquals(HudAction.SELECT, TempleInputMapper.resolveTouchDelta(10f, -12f))
        assertEquals(HudAction.NEXT, TempleInputMapper.resolveTouchDelta(80f, 5f))
        assertEquals(HudAction.PREV, TempleInputMapper.resolveTouchDelta(-90f, 10f))
        assertEquals(HudAction.NEXT, TempleInputMapper.resolveTouchDelta(4f, 70f))
        assertEquals(HudAction.PREV, TempleInputMapper.resolveTouchDelta(-6f, -65f))
    }
}
