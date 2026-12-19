package com.loginauto.alarm

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            // Re-ensure FCM topic subscription after reboot or APK update
            FcmHelper.subscribeToConfiguredTopic(context) { _, _ -> }
        }
    }
}
