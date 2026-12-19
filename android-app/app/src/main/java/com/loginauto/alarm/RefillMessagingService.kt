package com.loginauto.alarm

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class RefillMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        AlarmPrefs.setFcmToken(applicationContext, token)
        FcmHelper.subscribeToConfiguredTopic(applicationContext) { _, _ -> }
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        super.onMessageReceived(remoteMessage)

        val data = remoteMessage.data
        val alertId = data["alertId"].orEmpty().ifBlank {
            remoteMessage.messageId ?: "fcm-${System.currentTimeMillis()}"
        }
        val title = data["title"].orEmpty()
            .ifBlank { remoteMessage.notification?.title.orEmpty() }
            .ifBlank { "Refill Ready — Action Required" }
        val body = data["body"].orEmpty()
            .ifBlank { remoteMessage.notification?.body.orEmpty() }
            .ifBlank { "Check your refill monitor dashboard." }
        val playerId = data["playerId"].orEmpty()
        val amount = data["amount"].orEmpty()
        val message = data["message"].orEmpty()
        val ts = data["timestamp"]?.toLongOrNull() ?: System.currentTimeMillis()

        val payload = AlarmPayload(
            alertId = alertId,
            title = title,
            body = body,
            playerId = playerId,
            amount = amount,
            message = message,
            timestampMs = ts
        )

        AlarmPrefs.recordFcmPushReceived(applicationContext, title)
        try {
            AlarmForegroundService.startAlarm(applicationContext, payload, allowDuplicate = false)
        } catch (_: Throwable) {
            AlarmForegroundService.postFallbackNotification(applicationContext, payload)
            AlarmScheduler.triggerImmediateAlarmClock(applicationContext, payload)
        }
    }
}
