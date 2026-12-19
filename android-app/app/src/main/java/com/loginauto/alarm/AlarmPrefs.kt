package com.loginauto.alarm

import android.content.Context

object AlarmPrefs {
    private const val PREFS_NAME = "loginauto_alarm_prefs"
    private const val KEY_TOPIC = "fcm_topic"
    private const val KEY_DASHBOARD_URL = "dashboard_url"
    private const val KEY_VIBRATE = "vibrate_enabled"
    private const val KEY_ALARM_SOUND = "alarm_sound_id"
    private const val KEY_CUSTOM_SOUND_URI = "custom_sound_uri"
    private const val KEY_CUSTOM_SOUND_NAME = "custom_sound_name"
    private const val KEY_FCM_TOKEN = "fcm_token"
    private const val KEY_LAST_ALERT_ID = "last_alert_id"
    private const val KEY_LAST_ALERT_TIME = "last_alert_time"
    private const val KEY_LAST_ALERT_TITLE = "last_alert_title"
    private const val KEY_LAST_FCM_TIME = "last_fcm_push_time"
    private const val KEY_LAST_FCM_TITLE = "last_fcm_push_title"
    private const val KEY_LAST_SEEN_API_ALERT_ID = "last_seen_api_alert_id"

    private const val DEDUP_WINDOW_MS = 2 * 60 * 1000L

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun getTopic(context: Context): String {
        val raw = prefs(context).getString(KEY_TOPIC, null)
        return raw?.trim()?.ifBlank { null } ?: context.getString(R.string.default_fcm_topic)
    }

    fun setTopic(context: Context, topic: String) {
        val clean = topic.trim().ifBlank { context.getString(R.string.default_fcm_topic) }
        prefs(context).edit().putString(KEY_TOPIC, clean).apply()
    }

    fun getDashboardUrl(context: Context): String {
        val raw = prefs(context).getString(KEY_DASHBOARD_URL, null)
        return raw?.trim()?.ifBlank { null } ?: context.getString(R.string.default_dashboard_url)
    }

    fun setDashboardUrl(context: Context, url: String) {
        val clean = url.trim().trimEnd('/').ifBlank { context.getString(R.string.default_dashboard_url) }
        prefs(context).edit().putString(KEY_DASHBOARD_URL, clean).apply()
    }

    fun isVibrateEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_VIBRATE, true)

    fun setVibrateEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_VIBRATE, enabled).apply()
    }

    fun getAlarmSound(context: Context): AlarmSoundOption {
        val raw = prefs(context).getString(KEY_ALARM_SOUND, null)
        return AlarmSoundOption.fromId(raw)
    }

    fun setAlarmSound(context: Context, option: AlarmSoundOption) {
        prefs(context).edit().putString(KEY_ALARM_SOUND, option.id).apply()
    }

    fun getCustomSoundUri(context: Context): String =
        prefs(context).getString(KEY_CUSTOM_SOUND_URI, "").orEmpty()

    fun getCustomSoundName(context: Context): String =
        prefs(context).getString(KEY_CUSTOM_SOUND_NAME, "").orEmpty()

    fun setCustomSound(context: Context, uri: String, displayName: String) {
        prefs(context).edit()
            .putString(KEY_CUSTOM_SOUND_URI, uri)
            .putString(KEY_CUSTOM_SOUND_NAME, displayName)
            .putString(KEY_ALARM_SOUND, AlarmSoundOption.CUSTOM.id)
            .apply()
    }

    fun getFcmToken(context: Context): String =
        prefs(context).getString(KEY_FCM_TOKEN, "").orEmpty()

    fun setFcmToken(context: Context, token: String) {
        prefs(context).edit().putString(KEY_FCM_TOKEN, token).apply()
    }

    fun getLastAlertSummary(context: Context): Pair<String, Long> {
        val title = prefs(context).getString(KEY_LAST_ALERT_TITLE, "").orEmpty()
        val time = prefs(context).getLong(KEY_LAST_ALERT_TIME, 0L)
        return title to time
    }

    fun getLastSeenApiAlertId(context: Context): String =
        prefs(context).getString(KEY_LAST_SEEN_API_ALERT_ID, "").orEmpty()

    fun setLastSeenApiAlertId(context: Context, alertId: String) {
        prefs(context).edit().putString(KEY_LAST_SEEN_API_ALERT_ID, alertId).apply()
    }

    fun recordFcmPushReceived(context: Context, title: String) {
        prefs(context).edit()
            .putString(KEY_LAST_FCM_TITLE, title)
            .putLong(KEY_LAST_FCM_TIME, System.currentTimeMillis())
            .commit()
    }

    fun getLastFcmPushSummary(context: Context): Pair<String, Long> {
        val title = prefs(context).getString(KEY_LAST_FCM_TITLE, "").orEmpty()
        val time = prefs(context).getLong(KEY_LAST_FCM_TIME, 0L)
        return title to time
    }

    /**
     * Marks an alert as received and returns false if the same non-empty alertId
     * was already triggered within the deduplication window.
     */
    fun recordAndCheckShouldRing(context: Context, payload: AlarmPayload, allowDuplicate: Boolean): Boolean {
        val p = prefs(context)
        val now = System.currentTimeMillis()
        if (!allowDuplicate && payload.alertId.isNotBlank()) {
            val prevId = p.getString(KEY_LAST_ALERT_ID, "").orEmpty()
            val prevTime = p.getLong(KEY_LAST_ALERT_TIME, 0L)
            if (prevId == payload.alertId && now - prevTime < DEDUP_WINDOW_MS) {
                return false
            }
        }
        p.edit()
            .putString(KEY_LAST_ALERT_ID, payload.alertId)
            .putString(KEY_LAST_ALERT_TITLE, payload.title)
            .putLong(KEY_LAST_ALERT_TIME, now)
            .commit()
        return true
    }
}
