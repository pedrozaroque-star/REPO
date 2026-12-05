package com.tacosgavilan.pos

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Automatically relaunches Tacos Gavilan POS / KDS whenever the batteryless 12V DC tablet
 * finishes booting after a power outage, wall plug cycle, or silent OTA package self-update.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (
            action == Intent.ACTION_BOOT_COMPLETED ||
            action == Intent.ACTION_LOCKED_BOOT_COMPLETED ||
            action == Intent.ACTION_MY_PACKAGE_REPLACED
        ) {
            val launch = Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            try {
                context.startActivity(launch)
            } catch (_: Throwable) {
                // Handled by HOME launcher intent when configured as default kiosk launcher
            }
        }
    }
}
