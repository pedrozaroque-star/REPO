package com.tacosgavilan.pos

import android.view.KeyEvent

/**
 * Pure USB / Bluetooth KRS Hardware Bump Bar keycode mapper & WebView event builder.
 * Supports both top-row digits (`KEYCODE_1..9`, `KEYCODE_ENTER`) and numeric keypad codes
 * (`KEYCODE_NUMPAD_1..9`, `KEYCODE_NUMPAD_ENTER`) commonly emitted by industrial kitchen bump bars,
 * plus `R` (Recall), `A` (All-Day toggle), and `P` (Pull Forward in DT_WINDOW).
 */
object BumpBarMapper {
    data class BumpKey(
        val key: String,
        val domKey: String,
        val code: String,
        val androidKeyCode: Int
    )

    fun mapKeyCode(keyCode: Int): BumpKey? {
        return when (keyCode) {
            KeyEvent.KEYCODE_1, KeyEvent.KEYCODE_NUMPAD_1 -> BumpKey("1", "1", "Digit1", keyCode)
            KeyEvent.KEYCODE_2, KeyEvent.KEYCODE_NUMPAD_2 -> BumpKey("2", "2", "Digit2", keyCode)
            KeyEvent.KEYCODE_3, KeyEvent.KEYCODE_NUMPAD_3 -> BumpKey("3", "3", "Digit3", keyCode)
            KeyEvent.KEYCODE_4, KeyEvent.KEYCODE_NUMPAD_4 -> BumpKey("4", "4", "Digit4", keyCode)
            KeyEvent.KEYCODE_5, KeyEvent.KEYCODE_NUMPAD_5 -> BumpKey("5", "5", "Digit5", keyCode)
            KeyEvent.KEYCODE_6, KeyEvent.KEYCODE_NUMPAD_6 -> BumpKey("6", "6", "Digit6", keyCode)
            KeyEvent.KEYCODE_7, KeyEvent.KEYCODE_NUMPAD_7 -> BumpKey("7", "7", "Digit7", keyCode)
            KeyEvent.KEYCODE_8, KeyEvent.KEYCODE_NUMPAD_8 -> BumpKey("8", "8", "Digit8", keyCode)
            KeyEvent.KEYCODE_9, KeyEvent.KEYCODE_NUMPAD_9 -> BumpKey("9", "9", "Digit9", keyCode)
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> BumpKey("ENTER", "Enter", "Enter", keyCode)
            KeyEvent.KEYCODE_R -> BumpKey("R", "R", "KeyR", keyCode)
            KeyEvent.KEYCODE_A -> BumpKey("A", "A", "KeyA", keyCode)
            KeyEvent.KEYCODE_P -> BumpKey("P", "P", "KeyP", keyCode)
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_PAGE_UP -> BumpKey("PREV_PAGE", "ArrowLeft", "ArrowLeft", keyCode)
            KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_PAGE_DOWN -> BumpKey("NEXT_PAGE", "ArrowRight", "ArrowRight", keyCode)
            else -> null
        }
    }

    /**
     * Generates safe JavaScript that dispatches `CustomEvent('gavilan-bump-key', ...)` on `window`.
     * If no listener cancels the event (`preventDefault()`), falls back cleanly to a single synthetic
     * DOM `KeyboardEvent('keydown')` so KDS pages work seamlessly without double-firing.
     */
    fun buildDispatchJs(bumpKey: BumpKey): String {
        return "(function(){" +
            "var el=document.activeElement;" +
            "var tag=el&&el.tagName?el.tagName.toUpperCase():'';" +
            "if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||(el&&el.isContentEditable)){return;}" +
            "var ev=new CustomEvent('gavilan-bump-key',{" +
            "cancelable:true," +
            "detail:{key:'${bumpKey.key}',domKey:'${bumpKey.domKey}',code:'${bumpKey.code}',keyCode:${bumpKey.androidKeyCode},source:'android_hardware_bump_bar',timestamp:Date.now()}" +
            "});" +
            "var notCancelled=window.dispatchEvent(ev);" +
            "if(notCancelled){" +
            "window.dispatchEvent(new KeyboardEvent('keydown',{key:'${bumpKey.domKey}',code:'${bumpKey.code}',bubbles:true,cancelable:true}));" +
            "}" +
            "})();"
    }
}
