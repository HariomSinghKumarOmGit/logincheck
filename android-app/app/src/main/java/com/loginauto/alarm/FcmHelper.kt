package com.loginauto.alarm

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging

object FcmHelper {
    fun isFirebaseInitialized(context: Context): Boolean {
        return try {
            FirebaseApp.getApps(context).isNotEmpty() || FirebaseApp.initializeApp(context) != null
        } catch (_: Throwable) {
            false
        }
    }

    fun subscribeToConfiguredTopic(
        context: Context,
        onResult: (ok: Boolean, detail: String) -> Unit
    ) {
        if (!isFirebaseInitialized(context)) {
            onResult(false, "Firebase not configured yet (add app/google-services.json)")
            return
        }

        val topic = AlarmPrefs.getTopic(context)
        try {
            FirebaseMessaging.getInstance().subscribeToTopic(topic)
                .addOnCompleteListener { task ->
                    if (task.isSuccessful) {
                        onResult(true, "Connected • subscribed to '$topic'")
                    } else {
                        val err = task.exception?.message ?: "Subscription failed"
                        onResult(false, "Topic error: $err")
                    }
                }
        } catch (t: Throwable) {
            onResult(false, "FCM error: ${t.message ?: "unavailable"}")
        }
    }

    fun unsubscribeAndResubscribe(
        context: Context,
        oldTopic: String,
        newTopic: String,
        onResult: (ok: Boolean, detail: String) -> Unit
    ) {
        if (!isFirebaseInitialized(context)) {
            onResult(false, "Firebase not configured yet (add app/google-services.json)")
            return
        }

        val messaging = FirebaseMessaging.getInstance()
        if (oldTopic.isNotBlank() && oldTopic != newTopic) {
            messaging.unsubscribeFromTopic(oldTopic)
        }
        messaging.subscribeToTopic(newTopic)
            .addOnCompleteListener { task ->
                if (task.isSuccessful) {
                    onResult(true, "Connected • subscribed to '$newTopic'")
                } else {
                    val err = task.exception?.message ?: "Subscription failed"
                    onResult(false, "Topic error: $err")
                }
            }
    }

    fun fetchToken(
        context: Context,
        onResult: (token: String?) -> Unit
    ) {
        if (!isFirebaseInitialized(context)) {
            onResult(null)
            return
        }
        try {
            FirebaseMessaging.getInstance().token
                .addOnCompleteListener { task ->
                    if (task.isSuccessful && !task.result.isNullOrBlank()) {
                        val token = task.result
                        AlarmPrefs.setFcmToken(context, token)
                        onResult(token)
                    } else {
                        onResult(null)
                    }
                }
        } catch (_: Throwable) {
            onResult(null)
        }
    }
}
