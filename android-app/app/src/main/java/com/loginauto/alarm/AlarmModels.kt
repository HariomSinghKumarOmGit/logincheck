package com.loginauto.alarm

import android.content.Intent

data class AlarmPayload(
    val alertId: String,
    val title: String,
    val body: String,
    val playerId: String = "",
    val amount: String = "",
    val message: String = "",
    val timestampMs: Long = System.currentTimeMillis()
) {
    fun putInto(intent: Intent): Intent {
        intent.putExtra(EXTRA_ALERT_ID, alertId)
        intent.putExtra(EXTRA_TITLE, title)
        intent.putExtra(EXTRA_BODY, body)
        intent.putExtra(EXTRA_PLAYER_ID, playerId)
        intent.putExtra(EXTRA_AMOUNT, amount)
        intent.putExtra(EXTRA_MESSAGE, message)
        intent.putExtra(EXTRA_TIMESTAMP_MS, timestampMs)
        return intent
    }

    companion object {
        const val EXTRA_ALERT_ID = "extra_alert_id"
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_BODY = "extra_body"
        const val EXTRA_PLAYER_ID = "extra_player_id"
        const val EXTRA_AMOUNT = "extra_amount"
        const val EXTRA_MESSAGE = "extra_message"
        const val EXTRA_TIMESTAMP_MS = "extra_timestamp_ms"

        fun fromIntent(intent: Intent?): AlarmPayload {
            val alertId = intent?.getStringExtra(EXTRA_ALERT_ID).orEmpty().ifBlank {
                "local-${System.currentTimeMillis()}"
            }
            val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank {
                "Refill Ready — Action Required"
            }
            val body = intent?.getStringExtra(EXTRA_BODY).orEmpty().ifBlank {
                "A refill condition was triggered by the monitor."
            }
            return AlarmPayload(
                alertId = alertId,
                title = title,
                body = body,
                playerId = intent?.getStringExtra(EXTRA_PLAYER_ID).orEmpty(),
                amount = intent?.getStringExtra(EXTRA_AMOUNT).orEmpty(),
                message = intent?.getStringExtra(EXTRA_MESSAGE).orEmpty(),
                timestampMs = intent?.getLongExtra(EXTRA_TIMESTAMP_MS, System.currentTimeMillis())
                    ?: System.currentTimeMillis()
            )
        }
    }
}
