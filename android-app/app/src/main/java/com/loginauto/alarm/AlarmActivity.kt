package com.loginauto.alarm

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.view.animation.AlphaAnimation
import android.view.animation.Animation
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import com.loginauto.alarm.databinding.ActivityAlarmBinding
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class AlarmActivity : AppCompatActivity() {

    private lateinit var binding: ActivityAlarmBinding
    private lateinit var currentPayload: AlarmPayload

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableLockScreenDisplay()

        binding = ActivityAlarmBinding.inflate(layoutInflater)
        setContentView(binding.root)

        currentPayload = AlarmPayload.fromIntent(intent)
        bindPayload(currentPayload)
        startIconPulse()

        binding.btnStopAlarm.setOnClickListener {
            AlarmForegroundService.stopAlarm(this)
            finish()
        }

        binding.btnSnoozeAlarm.setOnClickListener {
            AlarmForegroundService.snoozeAlarm(this, currentPayload)
            finish()
        }

        // Prevent accidental back swipe from dismissing an active alarm silently
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // Intentionally require tapping Stop or Snooze
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        currentPayload = AlarmPayload.fromIntent(intent)
        bindPayload(currentPayload)
    }

    private fun enableLockScreenDisplay() {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
            val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            km?.requestDismissKeyguard(this, null)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
            )
        }
    }

    private fun bindPayload(payload: AlarmPayload) {
        binding.tvAlarmTitle.text = payload.title

        val metaParts = buildList {
            if (payload.playerId.isNotBlank()) add("ID: ${payload.playerId}")
            if (payload.amount.isNotBlank()) add("${payload.amount} NPR")
        }
        binding.tvAlarmMeta.text = if (metaParts.isNotEmpty()) {
            metaParts.joinToString("  •  ")
        } else {
            "URGENT REFILL ALERT"
        }

        binding.tvAlarmBody.text = payload.message.ifBlank { payload.body }

        val timeFmt = SimpleDateFormat("hh:mm:ss a  •  dd MMM yyyy", Locale.getDefault())
        binding.tvAlarmTime.text = timeFmt.format(Date(payload.timestampMs))
    }

    private fun startIconPulse() {
        val pulse = AlphaAnimation(1.0f, 0.3f).apply {
            duration = 550L
            repeatMode = Animation.REVERSE
            repeatCount = Animation.INFINITE
        }
        binding.ivAlarmIcon.startAnimation(pulse)
    }
}
