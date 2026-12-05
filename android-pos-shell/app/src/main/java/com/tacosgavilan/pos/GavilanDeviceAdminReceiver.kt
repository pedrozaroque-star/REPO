package com.tacosgavilan.pos

import android.app.admin.DeviceAdminReceiver
import android.content.ComponentName
import android.content.Context

class GavilanDeviceAdminReceiver : DeviceAdminReceiver() {
    companion object {
        fun componentName(context: Context): ComponentName {
            return ComponentName(context.applicationContext, GavilanDeviceAdminReceiver::class.java)
        }
    }
}
