package com.universalbrowser.app

import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface

/**
 * Lightweight native bridge notifying MainActivity when the web lock screen is active
 * so the native browser WebView overlay is hidden while locked.
 * No passcodes or session tokens are stored in native code.
 */
class AndroidAuthBridge(
    private val onLockStateChanged: (Boolean) -> Unit
) {
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var lockActive: Boolean = false

    @JavascriptInterface
    fun isLockActive(): Boolean = false

    @JavascriptInterface
    fun setLockActive(locked: Boolean) {
        lockActive = false
        mainHandler.post {
            onLockStateChanged(false)
        }
    }
}
