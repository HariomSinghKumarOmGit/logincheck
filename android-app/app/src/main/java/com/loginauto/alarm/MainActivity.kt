package com.loginauto.alarm

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.loginauto.alarm.databinding.ActivityMainBinding
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding

    private val requestNotifPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        Toast.makeText(
            this,
            if (granted) "Notifications allowed" else "Notifications denied — alarms won't show",
            Toast.LENGTH_SHORT
        ).show()
        refreshPermissionSummary()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        AlarmForegroundService.ensureAlarmChannel(this)

        binding.etDashboardUrl.setText(AlarmPrefs.getDashboardUrl(this))
        binding.etFcmTopic.setText(AlarmPrefs.getTopic(this))
        binding.swVibrate.isChecked = AlarmPrefs.isVibrateEnabled(this)

        setupListeners()
        connectFcm()
        refreshLastAlertText()
        refreshPermissionSummary()
    }

    override fun onResume() {
        super.onResume()
        refreshPermissionSummary()
        refreshLastAlertText()
    }

    private fun setupListeners() {
        binding.btnResubscribeFcm.setOnClickListener {
            connectFcm()
        }

        binding.btnCopyToken.setOnClickListener {
            val token = AlarmPrefs.getFcmToken(this)
            if (token.isBlank()) {
                Toast.makeText(this, "No FCM token yet — add google-services.json first", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("FCM Token", token))
            Toast.makeText(this, "FCM token copied", Toast.LENGTH_SHORT).show()
        }

        binding.btnTestAlarm.setOnClickListener {
            val payload = AlarmPayload(
                alertId = "test-${System.currentTimeMillis()}",
                title = "TEST ALARM — Refill Ready",
                body = "Amount: 1000 NPR — Tap STOP to silence.",
                playerId = "22187128",
                amount = "1000",
                message = "Your native Android alarm is working loudly even over the lock screen!",
                timestampMs = System.currentTimeMillis()
            )
            AlarmForegroundService.startAlarm(this, payload, allowDuplicate = true)
        }

        binding.btnStopAlarmMain.setOnClickListener {
            AlarmForegroundService.stopAlarm(this)
            Toast.makeText(this, "Alarm stopped", Toast.LENGTH_SHORT).show()
        }

        binding.btnPermNotifications.setOnClickListener {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                requestNotifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                openAppNotificationSettings()
            }
        }

        binding.btnPermBattery.setOnClickListener {
            requestBatteryOptimizationExemption()
        }

        binding.btnPermFullScreen.setOnClickListener {
            openFullScreenIntentSettings()
        }

        binding.btnPermExactAlarm.setOnClickListener {
            openExactAlarmSettings()
        }

        binding.btnRefreshStatus.setOnClickListener {
            fetchLiveMonitorStatus()
        }

        binding.btnOpenWeb.setOnClickListener {
            val base = AlarmPrefs.getDashboardUrl(this).trimEnd('/')
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$base/refill-monitor")))
        }

        binding.btnSaveSettings.setOnClickListener {
            val oldTopic = AlarmPrefs.getTopic(this)
            val newTopic = binding.etFcmTopic.text?.toString()?.trim().orEmpty()
                .ifBlank { getString(R.string.default_fcm_topic) }
            val newUrl = binding.etDashboardUrl.text?.toString()?.trim()?.trimEnd('/').orEmpty()
                .ifBlank { getString(R.string.default_dashboard_url) }

            AlarmPrefs.setDashboardUrl(this, newUrl)
            AlarmPrefs.setTopic(this, newTopic)
            AlarmPrefs.setVibrateEnabled(this, binding.swVibrate.isChecked)

            binding.tvFcmTopic.text = "Topic: $newTopic"
            FcmHelper.unsubscribeAndResubscribe(this, oldTopic, newTopic) { ok, detail ->
                runOnUiThread {
                    updateFcmStatusUi(ok, detail)
                }
            }
            Toast.makeText(this, "Settings saved", Toast.LENGTH_SHORT).show()
        }
    }

    private fun connectFcm() {
        val topic = AlarmPrefs.getTopic(this)
        binding.tvFcmTopic.text = "Topic: $topic"
        binding.tvFcmStatus.text = "Connecting to Firebase..."
        binding.tvFcmStatus.setTextColor(ContextCompat.getColor(this, R.color.accent_amber))

        FcmHelper.subscribeToConfiguredTopic(this) { ok, detail ->
            runOnUiThread {
                updateFcmStatusUi(ok, detail)
            }
        }

        FcmHelper.fetchToken(this) { token ->
            runOnUiThread {
                binding.tvFcmToken.text = if (!token.isNullOrBlank()) {
                    "Token: $token"
                } else {
                    "Token: unavailable (awaiting google-services.json)"
                }
            }
        }
    }

    private fun updateFcmStatusUi(ok: Boolean, detail: String) {
        binding.tvFcmStatus.text = detail
        val colorRes = if (ok) R.color.accent_emerald else R.color.accent_amber
        binding.tvFcmStatus.setTextColor(ContextCompat.getColor(this, colorRes))
    }

    private fun refreshLastAlertText() {
        val (title, timeMs) = AlarmPrefs.getLastAlertSummary(this)
        if (timeMs <= 0L) {
            binding.tvLastAlert.text = "Last alarm: none yet"
            return
        }
        val fmt = SimpleDateFormat("dd MMM, hh:mm:ss a", Locale.getDefault())
        binding.tvLastAlert.text = "Last alarm: $title (${fmt.format(Date(timeMs))})"
    }

    private fun refreshPermissionSummary() {
        val notifOk = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val batteryOk = pm.isIgnoringBatteryOptimizations(packageName)

        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val fullScreenOk = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            nm.canUseFullScreenIntent()
        } else {
            true
        }

        val am = getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val exactAlarmOk = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            am.canScheduleExactAlarms()
        } else {
            true
        }

        fun icon(ok: Boolean) = if (ok) "OK" else "NEEDED"

        binding.tvPermSummary.text = buildString {
            appendLine("• Notifications: ${icon(notifOk)}")
            appendLine("• Battery Unrestricted: ${icon(batteryOk)}")
            appendLine("• Full-Screen Alarm: ${icon(fullScreenOk)}")
            append("• Exact Alarms (Snooze): ${icon(exactAlarmOk)}")
        }
    }

    private fun openAppNotificationSettings() {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        }
        startActivity(intent)
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryOptimizationExemption() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (pm.isIgnoringBatteryOptimizations(packageName)) {
                Toast.makeText(this, "Already set to Unrestricted", Toast.LENGTH_SHORT).show()
                return
            }
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:$packageName")
            )
            startActivity(intent)
        } catch (_: Throwable) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun openFullScreenIntentSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                val intent = Intent(
                    Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                    Uri.parse("package:$packageName")
                )
                startActivity(intent)
                return
            } catch (_: Throwable) {
                // Fall through to app settings
            }
        }
        Toast.makeText(this, "Full-screen alarms are automatically enabled on this Android version.", Toast.LENGTH_SHORT).show()
    }

    private fun openExactAlarmSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                val intent = Intent(
                    Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                    Uri.parse("package:$packageName")
                )
                startActivity(intent)
                return
            } catch (_: Throwable) {
                // Fall through
            }
        }
        Toast.makeText(this, "Exact alarms are automatically enabled on this Android version.", Toast.LENGTH_SHORT).show()
    }

    private fun fetchLiveMonitorStatus() {
        val urlText = binding.etDashboardUrl.text?.toString()?.trim()?.trimEnd('/').orEmpty()
            .ifBlank { AlarmPrefs.getDashboardUrl(this) }
        AlarmPrefs.setDashboardUrl(this, urlText)
        binding.tvLiveStatus.text = "Fetching status..."

        thread {
            var conn: HttpURLConnection? = null
            try {
                val url = URL("$urlText/api/refill-monitor")
                conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 8000
                    readTimeout = 8000
                }
                val code = conn.responseCode
                val body = (if (code in 200..299) conn.inputStream else conn.errorStream)
                    ?.bufferedReader()
                    ?.use { it.readText() }
                    .orEmpty()

                if (code !in 200..299) {
                    runOnUiThread {
                        binding.tvLiveStatus.text = "HTTP $code while checking $urlText/api/refill-monitor"
                    }
                    return@thread
                }

                val json = JSONObject(body)
                val cloudEnabled = json.optBoolean("cloudEnabled", true)
                val cycleCount = json.optInt("cycleCount", 0)
                val alertCount = json.optInt("alertCount", 0)
                val lastSource = json.optString("lastSource", "unknown")
                val lastError = if (json.isNull("lastError")) "" else json.optString("lastError", "")
                val lastCycleAt = if (json.isNull("lastCycleAt")) "" else json.optString("lastCycleAt", "")

                val latestAlertObj = json.optJSONObject("latestAlert")
                val latestAlertLine = if (latestAlertObj != null) {
                    "Latest Alert: ID ${latestAlertObj.optString("playerId")} (${latestAlertObj.optInt("amount")} NPR)"
                } else {
                    "Latest Alert: none"
                }

                val summary = buildString {
                    appendLine("Cloud Monitor: ${if (cloudEnabled) "ACTIVE" else "PAUSED"}")
                    appendLine("Cycles: $cycleCount  •  Alerts: $alertCount  •  Source: $lastSource")
                    appendLine(latestAlertLine)
                    if (lastCycleAt.isNotBlank()) appendLine("Last Check: $lastCycleAt")
                    if (lastError.isNotBlank()) append("Error: $lastError")
                }.trim()

                runOnUiThread {
                    binding.tvLiveStatus.text = summary
                }
            } catch (t: Throwable) {
                runOnUiThread {
                    binding.tvLiveStatus.text = "Failed: ${t.message ?: "Network error"}"
                }
            } finally {
                conn?.disconnect()
            }
        }
    }
}
