package com.loginauto.alarm

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val payload = AlarmPayload.fromIntent(intent)
        AlarmForegroundService.startAlarm(context, payload, allowDuplicate = true)
    }
}
