package com.tacosgavilan.pos

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import org.json.JSONObject

/**
 * Receives silent `PackageInstaller` session commit broadcasts (`ACTION_INSTALL_COMMITTED`)
 * from `GuardianManager.installOtaApk`, records status telemetry, and relaunches `MainActivity`
 * after successful zero-touch OTA updates.
 */
class OtaInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != GuardianManager.ACTION_INSTALL_COMMITTED) return

        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""

        val statusName = when (status) {
            PackageInstaller.STATUS_SUCCESS -> "SUCCESS"
            PackageInstaller.STATUS_PENDING_USER_ACTION -> "PENDING_USER_ACTION"
            PackageInstaller.STATUS_FAILURE_ABORTED -> "FAILURE_ABORTED"
            PackageInstaller.STATUS_FAILURE_BLOCKED -> "FAILURE_BLOCKED"
            PackageInstaller.STATUS_FAILURE_CONFLICT -> "FAILURE_CONFLICT"
            PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "FAILURE_INCOMPATIBLE"
            PackageInstaller.STATUS_FAILURE_INVALID -> "FAILURE_INVALID"
            PackageInstaller.STATUS_FAILURE_STORAGE -> "FAILURE_STORAGE"
            else -> "FAILURE_$status"
        }

        try {
            val prefs = TerminalPrefs(context)
            val record = JSONObject().apply {
                put("ok", status == PackageInstaller.STATUS_SUCCESS)
                put("status", statusName)
                put("code", status)
                put("message", statusMessage.ifBlank { statusName })
                put("timestampMs", System.currentTimeMillis())
            }
            prefs.setLastOtaStatus(record.toString())
        } catch (_: Throwable) {
        }

        if (status == PackageInstaller.STATUS_SUCCESS) {
            val launch = Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            try {
                context.startActivity(launch)
            } catch (_: Throwable) {
            }
        }
    }
}
