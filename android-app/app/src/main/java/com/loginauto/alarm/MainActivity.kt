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
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.LayoutInflater
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.recyclerview.widget.LinearLayoutManager
import com.loginauto.alarm.databinding.ActivityMainBinding
import com.loginauto.alarm.databinding.DialogPermissionsSetupBinding
import com.loginauto.alarm.databinding.ItemAlarmSoundBinding
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {

    private enum class LogFilter { ALL, ALERT, ERROR, IGNORED }

    private lateinit var binding: ActivityMainBinding
    private lateinit var previewSoundEngine: AlarmSoundEngine
    private val logAdapter = CheckLogAdapter()
    private val pollHandler = Handler(Looper.getMainLooper())
    private val bannerHandler = Handler(Looper.getMainLooper())

    private var currentSnapshot: MonitorSnapshotData? = null
    private var activeFilter: LogFilter = LogFilter.ALL
    private var isBusy: Boolean = false
    private var configFieldsInitialized: Boolean = false
    private var apiAlertInitialized: Boolean = false
    private var fcmConnected: Boolean = false
    private var previewingSoundId: String? = null
    private var updatingPermSwitches: Boolean = false
    private var permPromptShownThisLaunch: Boolean = false
    private var activePermDialog: AlertDialog? = null
    private var permDialogBinding: DialogPermissionsSetupBinding? = null

    private val pickCustomAudio = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        if (uri == null) return@registerForActivityResult
        try {
            contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        } catch (_: SecurityException) {
            // Some providers don't support persistable grants; URI may still work
        }
        val name = resolveDisplayName(uri) ?: "Custom audio"
        AlarmPrefs.setCustomSound(this, uri.toString(), name)
        renderSoundPicker()
        showFeedback("Alarm sound set to $name.", isError = false)
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!isBusy) {
                fetchLiveSnapshot(showErrorBanner = false)
            }
            pollHandler.postDelayed(this, POLL_INTERVAL_MS)
        }
    }

    private val hideBannerRunnable = Runnable {
        binding.layoutFeedbackBanner.visibility = View.GONE
    }

    private val requestNotifPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        showFeedback(
            if (granted) "Notifications enabled." else "Notifications denied — alarms cannot show.",
            isError = !granted
        )
        refreshPermissionSummary()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        // Respect system bar / notch safe areas cleanly
        ViewCompat.setOnApplyWindowInsetsListener(binding.rootContainer) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        AlarmForegroundService.ensureAlarmChannel(this)
        previewSoundEngine = AlarmSoundEngine(this)

        binding.rvCheckLogs.layoutManager = LinearLayoutManager(this)
        binding.rvCheckLogs.adapter = logAdapter

        binding.etDashboardUrl.setText(AlarmPrefs.getDashboardUrl(this))
        binding.etFcmTopic.setText(AlarmPrefs.getTopic(this))
        binding.swVibrate.isChecked = AlarmPrefs.isVibrateEnabled(this)

        binding.tvAppVersion.text = "App version: v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})"
        setupNavigation()
        setupListeners()
        renderSoundPicker()
        connectFcm()
        refreshLastAlertText()
        refreshPermissionSummary()
        fetchLiveSnapshot(showErrorBanner = true)
        maybePromptPermissionsUpfront()
        AppUpdater.checkForUpdate(this, silentIfUpToDate = true) { status ->
            binding.tvAppVersion.text = status
        }
    }

    override fun onResume() {
        super.onResume()
        refreshPermissionSummary()
        refreshLastAlertText()
        pollHandler.removeCallbacks(pollRunnable)
        pollHandler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
    }

    override fun onPause() {
        pollHandler.removeCallbacks(pollRunnable)
        stopSoundPreview()
        super.onPause()
    }

    override fun onDestroy() {
        pollHandler.removeCallbacks(pollRunnable)
        bannerHandler.removeCallbacks(hideBannerRunnable)
        stopSoundPreview()
        activePermDialog?.dismiss()
        activePermDialog = null
        permDialogBinding = null
        super.onDestroy()
    }

    private fun setupNavigation() {
        binding.bottomNav.setOnItemSelectedListener { item ->
            when (item.itemId) {
                R.id.nav_monitor -> {
                    showTab(binding.tabMonitor)
                    true
                }
                R.id.nav_account -> {
                    showTab(binding.tabAccount)
                    true
                }
                R.id.nav_alarm -> {
                    showTab(binding.tabAlarm)
                    refreshPermissionSummary()
                    refreshLastAlertText()
                    true
                }
                else -> false
            }
        }
    }

    private fun showTab(target: View) {
        binding.tabMonitor.visibility = if (target === binding.tabMonitor) View.VISIBLE else View.GONE
        binding.tabAccount.visibility = if (target === binding.tabAccount) View.VISIBLE else View.GONE
        binding.tabAlarm.visibility = if (target === binding.tabAlarm) View.VISIBLE else View.GONE
    }

    private fun setupListeners() {
        // Header refresh
        binding.btnHeaderRefresh.setOnClickListener {
            fetchLiveSnapshot(showErrorBanner = true)
        }

        // Last error quick jump to login tab
        binding.btnLastErrorRelogin.setOnClickListener {
            binding.bottomNav.selectedItemId = R.id.nav_account
            binding.etLoginId.requestFocus()
        }

        // Filter chips for live ID check results
        binding.chipGroupFilter.setOnCheckedStateChangeListener { _, checkedIds ->
            activeFilter = when (checkedIds.firstOrNull()) {
                R.id.chipFilterAlert -> LogFilter.ALERT
                R.id.chipFilterError -> LogFilter.ERROR
                R.id.chipFilterIgnored -> LogFilter.IGNORED
                else -> LogFilter.ALL
            }
            renderFilteredLogs()
        }

        // Cloud cron controls
        binding.btnToggleCloudCron.setOnClickListener {
            val nextEnabled = !(currentSnapshot?.cloudEnabled ?: true)
            runApiAction(
                busyMessage = if (nextEnabled) "Resuming cloud cron..." else "Pausing cloud cron...",
                call = { url -> MonitorApiClient.setCloudEnabled(url, nextEnabled) },
                onSuccess = { res ->
                    val msg = if (nextEnabled) {
                        if (res.dispatchTriggered == true) {
                            "Cloud cron resumed. ${res.dispatchMessage.orEmpty()}"
                        } else {
                            "Cloud cron enabled."
                        }
                    } else {
                        "Cloud cron paused."
                    }
                    showFeedback(msg.trim(), isError = false)
                }
            )
        }

        binding.btnRunCloudNow.setOnClickListener {
            runApiAction(
                busyMessage = "Triggering cloud check...",
                call = { url -> MonitorApiClient.triggerGitHub(url) },
                onSuccess = { res ->
                    val triggered = res.dispatchTriggered == true
                    val msg = res.dispatchMessage ?: if (triggered) "Cloud run triggered." else "Could not trigger cloud run."
                    showFeedback(msg, isError = !triggered)
                }
            )
        }

        // 1win Login Credentials actions
        binding.btnSaveAndLogin.setOnClickListener {
            val loginId = binding.etLoginId.text?.toString()?.trim().orEmpty()
            val password = binding.etLoginPassword.text?.toString().orEmpty()
            val hasSaved = currentSnapshot?.hasCloudCredentials == true

            if (!hasSaved && (loginId.isBlank() || password.isBlank())) {
                showFeedback("Enter both 1win email/login ID and password.", isError = true)
                return@setOnClickListener
            }

            runApiAction(
                busyMessage = "Saving credentials & triggering 1win login...",
                call = { url -> MonitorApiClient.loginWithCredentials(url, loginId, password) },
                onSuccess = { res ->
                    binding.etLoginPassword.setText("")
                    val msg = when {
                        res.dispatchTriggered == true ->
                            "Credentials saved & login triggered. Logs update in ~30–60s."
                        res.dispatchMessage != null ->
                            "Credentials saved. ${res.dispatchMessage}"
                        else ->
                            "Credentials saved and login requested."
                    }
                    showFeedback(msg, isError = res.dispatchTriggered == false)
                }
            )
        }

        binding.btnSaveCredsOnly.setOnClickListener {
            val loginId = binding.etLoginId.text?.toString()?.trim().orEmpty()
            val password = binding.etLoginPassword.text?.toString().orEmpty()
            if (loginId.isBlank() || password.isBlank()) {
                showFeedback("Enter both 1win email/login ID and password first.", isError = true)
                return@setOnClickListener
            }
            runApiAction(
                busyMessage = "Saving encrypted credentials...",
                call = { url -> MonitorApiClient.saveCredentials(url, loginId, password) },
                onSuccess = {
                    binding.etLoginPassword.setText("")
                    showFeedback("1win login saved encrypted on server.", isError = false)
                }
            )
        }

        binding.btnClearCreds.setOnClickListener {
            runApiAction(
                busyMessage = "Clearing saved credentials...",
                call = { url -> MonitorApiClient.clearCredentials(url) },
                onSuccess = {
                    binding.etLoginId.setText("")
                    binding.etLoginPassword.setText("")
                    showFeedback("Stored 1win credentials cleared.", isError = false)
                }
            )
        }

        // Player IDs & settings
        binding.btnSaveConfig.setOnClickListener {
            val rawIds = binding.etPlayerIds.text?.toString().orEmpty()
            val ids = rawIds
                .split(Regex("[\\n,\\s]+"))
                .map { it.trim() }
                .filter { it.isNotBlank() }
                .distinct()
            val amount = binding.etAmount.text?.toString()?.toIntOrNull()?.coerceAtLeast(150) ?: 1000
            val interval = binding.etIntervalSec.text?.toString()?.toIntOrNull()?.coerceAtLeast(5) ?: 20

            runApiAction(
                busyMessage = "Saving IDs & settings...",
                call = { url -> MonitorApiClient.updateConfig(url, ids, amount, interval) },
                onSuccess = { res ->
                    res.snapshot?.let { syncConfigFields(it) }
                    showFeedback("Saved ${ids.size} ID(s), $amount NPR, every ${interval}s.", isError = false)
                }
            )
        }

        // Optional session token import toggle
        binding.btnToggleSessionImport.setOnClickListener {
            val visible = binding.layoutSessionImport.visibility == View.VISIBLE
            binding.layoutSessionImport.visibility = if (visible) View.GONE else View.VISIBLE
            binding.btnToggleSessionImport.text =
                if (visible) "Import 1win session token" else "Hide session token import"
        }

        binding.btnImportSession.setOnClickListener {
            val token = binding.etSessionToken.text?.toString()?.trim().orEmpty()
            if (token.isBlank()) {
                showFeedback("Paste a base64 or JSON storageState token first.", isError = true)
                return@setOnClickListener
            }
            runApiAction(
                busyMessage = "Saving encrypted session...",
                call = { url -> MonitorApiClient.importSessionToken(url, token) },
                onSuccess = {
                    binding.etSessionToken.setText("")
                    binding.layoutSessionImport.visibility = View.GONE
                    binding.btnToggleSessionImport.text = "Import 1win session token"
                    showFeedback("1win session token saved encrypted.", isError = false)
                }
            )
        }

        // Alarm & Firebase controls (unchanged reliability!)
        binding.btnTestAlarm.setOnClickListener {
            stopSoundPreview()
            val payload = AlarmPayload(
                alertId = "test-${System.currentTimeMillis()}",
                title = "TEST ALARM — Refill Ready",
                body = "Amount: 1000 NPR — Tap STOP to silence.",
                playerId = "22187128",
                amount = "1000",
                message = "Native lock-screen alarm is working loudly even in silent mode.",
                timestampMs = System.currentTimeMillis()
            )
            AlarmForegroundService.startAlarm(this, payload, allowDuplicate = true)
        }

        binding.btnStopAlarmMain.setOnClickListener {
            stopSoundPreview()
            AlarmForegroundService.stopAlarm(this)
            showFeedback("Alarm stopped.", isError = false)
        }

        binding.btnPickCustomSound.setOnClickListener {
            stopSoundPreview()
            pickCustomAudio.launch(arrayOf("audio/*"))
        }

        binding.btnResubscribeFcm.setOnClickListener {
            connectFcm()
        }

        binding.btnCopyToken.setOnClickListener {
            val token = AlarmPrefs.getFcmToken(this)
            if (token.isBlank()) {
                showFeedback("No FCM token yet — check google-services.json.", isError = true)
                return@setOnClickListener
            }
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("FCM Token", token))
            Toast.makeText(this, "FCM token copied", Toast.LENGTH_SHORT).show()
        }

        binding.swPermNotifications.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            handleNotificationPermissionToggle()
        }

        binding.swPermBattery.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            requestBatteryOptimizationExemption()
        }

        binding.swPermFullScreen.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            openFullScreenIntentSettings()
        }

        binding.swPermExactAlarm.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            openExactAlarmSettings()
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
            showFeedback("Connection settings saved.", isError = false)
            fetchLiveSnapshot(showErrorBanner = true)
        }

        binding.btnOpenWeb.setOnClickListener {
            val base = AlarmPrefs.getDashboardUrl(this).trimEnd('/')
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$base/refill-monitor")))
        }

        binding.btnCheckUpdates.setOnClickListener {
            AppUpdater.checkForUpdate(this, silentIfUpToDate = false) { status ->
                binding.tvAppVersion.text = status
            }
        }
    }

    private fun fetchLiveSnapshot(showErrorBanner: Boolean) {
        val baseUrl = AlarmPrefs.getDashboardUrl(this)
        thread {
            val result = MonitorApiClient.fetchSnapshot(baseUrl)
            runOnUiThread {
                if (result.ok && result.snapshot != null) {
                    applySnapshot(result.snapshot)
                } else if (showErrorBanner) {
                    showFeedback(result.error ?: "Could not reach $baseUrl", isError = true)
                    binding.tvHeaderSubtitle.text = "Offline — check URL or connection"
                    setDotColor(R.color.accent_red)
                }
            }
        }
    }

    private fun runApiAction(
        busyMessage: String,
        call: (baseUrl: String) -> ApiCallResult,
        onSuccess: (ApiCallResult) -> Unit
    ) {
        if (isBusy) return
        setBusy(true)
        showFeedback(busyMessage, isError = false, autoHide = false)
        val baseUrl = AlarmPrefs.getDashboardUrl(this)

        thread {
            val result = call(baseUrl)
            runOnUiThread {
                setBusy(false)
                result.snapshot?.let { applySnapshot(it) }
                if (result.ok) {
                    onSuccess(result)
                } else {
                    showFeedback(result.error ?: "Request failed.", isError = true, autoHide = false)
                }
            }
        }
    }

    private fun setBusy(busy: Boolean) {
        isBusy = busy
        val enabled = !busy
        binding.btnToggleCloudCron.isEnabled = enabled
        binding.btnRunCloudNow.isEnabled = enabled
        binding.btnSaveAndLogin.isEnabled = enabled
        binding.btnSaveCredsOnly.isEnabled = enabled
        binding.btnClearCreds.isEnabled = enabled
        binding.btnSaveConfig.isEnabled = enabled
        binding.btnImportSession.isEnabled = enabled
    }

    private fun applySnapshot(s: MonitorSnapshotData) {
        currentSnapshot = s

        // Header live state
        if (s.cloudEnabled) {
            setDotColor(R.color.accent_emerald)
            binding.tvHeaderSubtitle.text = "Cloud active · ${s.config.intervalSeconds}s · ${s.config.ids.size} ID(s)"
        } else {
            setDotColor(R.color.accent_amber)
            binding.tvHeaderSubtitle.text = "Cloud paused · ${s.config.ids.size} ID(s)"
        }

        // Top pill badges (exact match to web app)
        styleBadge(
            binding.badgeCron,
            if (s.cloudEnabled) "Cron: Active (${s.config.intervalSeconds}s)" else "Cron: Paused",
            if (s.cloudEnabled) R.color.accent_emerald_solid else R.color.surface_muted,
            if (s.cloudEnabled) R.color.white else R.color.text_secondary
        )
        styleBadge(
            binding.badgeSession,
            if (s.hasCloudSession) "Session synced" else "No session",
            if (s.hasCloudSession) R.color.accent_blue_solid else R.color.surface_muted,
            if (s.hasCloudSession) R.color.white else R.color.text_secondary
        )
        styleBadge(
            binding.badgeLogin,
            if (s.hasCloudCredentials) "Login saved" else "No login",
            if (s.hasCloudCredentials) R.color.accent_emerald_dim else R.color.surface_muted,
            if (s.hasCloudCredentials) R.color.accent_emerald else R.color.text_secondary
        )
        updateFcmHeaderBadge()

        // KPI metrics
        binding.tvStatCycles.text = s.cycleCount.toString()
        binding.tvStatAlerts.text = s.alertCount.toString()
        binding.tvStatActiveId.text = s.currentPlayerId
            ?: s.config.ids.firstOrNull()
            ?: "—"
        binding.tvStatLastRun.text = MonitorApiClient.formatIsoTime(s.lastCycleAt)

        // Cloud pause / resume button
        if (s.cloudEnabled) {
            binding.btnToggleCloudCron.text = "Pause cron"
            binding.btnToggleCloudCron.setIconResource(R.drawable.ic_pause)
        } else {
            binding.btnToggleCloudCron.text = "Resume cron"
            binding.btnToggleCloudCron.setIconResource(R.drawable.ic_play)
        }

        // Last error banner
        val err = s.lastError
        if (!err.isNullOrBlank()) {
            binding.layoutLastError.visibility = View.VISIBLE
            binding.tvLastErrorText.text = err
            val isAuth = Regex("/login|session|unauthorized|unauthenticated|credential|auth", RegexOption.IGNORE_CASE)
                .containsMatchIn(err)
            binding.btnLastErrorRelogin.visibility = if (isAuth) View.VISIBLE else View.GONE
        } else {
            binding.layoutLastError.visibility = View.GONE
        }

        // 1win Login Credentials card
        if (s.hasCloudCredentials) {
            styleBadge(
                binding.tvCredsStatusBadge,
                "Saved · Auto ${s.autoReloginIntervalMinutes}m",
                R.color.accent_emerald_solid,
                R.color.white
            )
            binding.tvCredsDescription.text = if (!s.loginHint.isNullOrBlank()) {
                "Encrypted login saved for ${s.loginHint}. Auto re-logins every ${s.autoReloginIntervalMinutes} minutes."
            } else {
                "Encrypted login saved. Auto re-logins every ${s.autoReloginIntervalMinutes} minutes."
            }
            binding.etLoginId.hint = if (!s.loginHint.isNullOrBlank()) {
                "Saved (${s.loginHint}) — enter to update"
            } else {
                "Saved — enter new ID to update"
            }
            binding.btnSaveAndLogin.text = "Login to 1win now"
            binding.btnClearCreds.visibility = View.VISIBLE
        } else {
            styleBadge(
                binding.tvCredsStatusBadge,
                "Not saved",
                R.color.surface_muted,
                R.color.text_secondary
            )
            binding.tvCredsDescription.text =
                "Enter your 1win email/ID & password once. Saved encrypted on the server with automatic 40m re-login."
            binding.etLoginId.hint = "1win email or login ID"
            binding.btnSaveAndLogin.text = "Save & Login to 1win"
            binding.btnClearCreds.visibility = View.GONE
        }

        if (s.hasCloudCredentials && (!s.lastLoginAt.isNullOrBlank() || !s.nextReloginAt.isNullOrBlank())) {
            binding.layoutLoginTimes.visibility = View.VISIBLE
            binding.tvLastLoginAt.text = "Last: ${MonitorApiClient.formatIsoTime(s.lastLoginAt)}"
            binding.tvNextReloginAt.text = "Next: ${MonitorApiClient.formatIsoTime(s.nextReloginAt)}"
        } else {
            binding.layoutLoginTimes.visibility = View.GONE
        }

        // Sync IDs/amount/interval once on initial load so typing isn't overwritten by polling
        if (!configFieldsInitialized) {
            syncConfigFields(s)
            configFieldsInitialized = true
        }

        handleIncomingApiAlert(s.latestAlert)
        refreshLastAlertText()
        renderFilteredLogs()
    }

    private fun handleIncomingApiAlert(latest: LatestAlertData?) {
        if (latest == null || latest.alertId.isBlank()) {
            apiAlertInitialized = true
            return
        }
        val prevSeenId = AlarmPrefs.getLastSeenApiAlertId(this)
        if (!apiAlertInitialized) {
            // Establish baseline on first poll so opening the app doesn't re-ring an old alert
            apiAlertInitialized = true
            if (prevSeenId != latest.alertId) {
                AlarmPrefs.setLastSeenApiAlertId(this, latest.alertId)
            }
            return
        }
        if (latest.alertId != prevSeenId) {
            AlarmPrefs.setLastSeenApiAlertId(this, latest.alertId)
            val payload = AlarmPayload(
                alertId = latest.alertId,
                title = formatRefillAlertTitle(latest.playerId, latest.message),
                body = "Amount: ${latest.amount} NPR — \"${latest.message}\"",
                playerId = latest.playerId,
                amount = latest.amount.toString(),
                message = latest.message,
                timestampMs = MonitorApiClient.parseIsoMillis(latest.timestamp)
            )
            // Deduplicates automatically if FCM already triggered the same alertId
            AlarmForegroundService.startAlarm(this, payload, allowDuplicate = false)
        }
    }

    private fun formatRefillAlertTitle(playerId: String, message: String): String {
        val lower = message.lowercase(Locale.US)
        val isLowCash = lower.contains("insufficient") ||
            lower.contains("not enough") ||
            lower.contains("low balance") ||
            lower.contains("less cash") ||
            lower.contains("available balance")
        return if (isLowCash) {
            "Low Profile Cash (Ready) — ID $playerId"
        } else {
            "Cash Limit Exceeded — ID $playerId"
        }
    }

    private fun syncConfigFields(s: MonitorSnapshotData) {
        binding.etPlayerIds.setText(s.config.ids.joinToString("\n"))
        binding.etAmount.setText(s.config.amount.toString())
        binding.etIntervalSec.setText(s.config.intervalSeconds.toString())
    }

    private fun renderFilteredLogs() {
        val allLogs = currentSnapshot?.logs.orEmpty()
        val filtered = when (activeFilter) {
            LogFilter.ALL -> allLogs
            LogFilter.ALERT -> allLogs.filter { it.outcome == "ALERT" }
            LogFilter.ERROR -> allLogs.filter { it.outcome == "ERROR" || it.outcome == "AUTH_REQUIRED" }
            LogFilter.IGNORED -> allLogs.filter { it.outcome == "IGNORED" }
        }
        binding.tvLogCount.text = "${filtered.size} ${if (filtered.size == 1) "entry" else "entries"}"
        logAdapter.submitList(filtered)

        if (filtered.isEmpty()) {
            binding.tvEmptyLogs.visibility = View.VISIBLE
            binding.rvCheckLogs.visibility = View.GONE
            binding.tvEmptyLogs.text = if (allLogs.isEmpty()) {
                "No checks recorded yet. Trigger a cloud run or configure your 1win login in IDs & Login."
            } else {
                "No entries match this filter."
            }
        } else {
            binding.tvEmptyLogs.visibility = View.GONE
            binding.rvCheckLogs.visibility = View.VISIBLE
        }
    }

    private fun showFeedback(message: String, isError: Boolean, autoHide: Boolean = true) {
        bannerHandler.removeCallbacks(hideBannerRunnable)
        binding.layoutFeedbackBanner.visibility = View.VISIBLE
        binding.layoutFeedbackBanner.setBackgroundResource(
            if (isError) R.drawable.bg_banner_error else R.drawable.bg_banner_success
        )
        binding.tvFeedbackBanner.text = message
        binding.btnFeedbackAction.visibility = View.GONE
        if (autoHide && !isError) {
            bannerHandler.postDelayed(hideBannerRunnable, 5_000L)
        }
    }

    private fun styleBadge(view: android.widget.TextView, text: String, bgColorRes: Int, textColorRes: Int) {
        view.text = text
        view.setTextColor(ContextCompat.getColor(this, textColorRes))
        val bg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = 999f * resources.displayMetrics.density
            setColor(ContextCompat.getColor(this@MainActivity, bgColorRes))
        }
        view.background = bg
    }

    private fun setDotColor(colorRes: Int) {
        val dot = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(ContextCompat.getColor(this@MainActivity, colorRes))
        }
        binding.viewHeaderStatusDot.background = dot
    }

    private fun connectFcm() {
        val topic = AlarmPrefs.getTopic(this)
        binding.tvFcmTopic.text = "Topic: $topic"
        binding.tvFcmStatus.text = "Connecting to Firebase..."
        binding.tvFcmStatus.setTextColor(ContextCompat.getColor(this, R.color.accent_amber_text))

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
                    "Token: unavailable"
                }
            }
        }
    }

    private fun updateFcmStatusUi(ok: Boolean, detail: String) {
        fcmConnected = ok
        binding.tvFcmStatus.text = detail
        val colorRes = if (ok) R.color.accent_emerald else R.color.accent_amber_text
        binding.tvFcmStatus.setTextColor(ContextCompat.getColor(this, colorRes))
        updateFcmHeaderBadge()
    }

    private fun updateFcmHeaderBadge() {
        styleBadge(
            binding.badgeFcmHeader,
            if (fcmConnected) "Alarm: Ready" else "Alarm: Check FCM",
            if (fcmConnected) R.color.accent_emerald_dim else R.color.accent_amber_dim,
            if (fcmConnected) R.color.accent_emerald else R.color.accent_amber_text
        )
    }

    private fun renderSoundPicker() {
        val selected = AlarmPrefs.getAlarmSound(this)
        val customName = AlarmPrefs.getCustomSoundName(this)
        val customUri = AlarmPrefs.getCustomSoundUri(this)

        val activeLabel = if (selected == AlarmSoundOption.CUSTOM && customName.isNotBlank()) {
            "Custom: $customName"
        } else {
            selected.label
        }
        binding.tvSelectedSoundSummary.text =
            "Active: $activeLabel. Tap a row to select or the play button to preview."

        binding.layoutSoundList.removeAllViews()
        val inflater = LayoutInflater.from(this)
        for (option in AlarmSoundOption.entries) {
            val rowBinding = ItemAlarmSoundBinding.inflate(inflater, binding.layoutSoundList, false)
            val isSelected = option == selected
            val isPreviewing = option.id == previewingSoundId

            rowBinding.soundRowRoot.setBackgroundResource(
                if (isSelected) R.drawable.bg_log_card_alert else R.drawable.bg_log_card
            )
            rowBinding.rbSoundSelected.isChecked = isSelected
            rowBinding.tvSoundTitle.text = option.label
            rowBinding.tvSoundDesc.text =
                if (option == AlarmSoundOption.CUSTOM && customName.isNotBlank()) {
                    "Selected file: $customName"
                } else {
                    option.description
                }

            rowBinding.btnPreviewSound.setIconResource(
                if (isPreviewing) R.drawable.ic_stop else R.drawable.ic_play
            )
            rowBinding.btnPreviewSound.contentDescription =
                if (isPreviewing) "Stop preview" else "Preview ${option.label}"

            rowBinding.soundRowRoot.setOnClickListener {
                if (option == AlarmSoundOption.CUSTOM && customUri.isBlank()) {
                    stopSoundPreview()
                    pickCustomAudio.launch(arrayOf("audio/*"))
                    return@setOnClickListener
                }
                AlarmPrefs.setAlarmSound(this, option)
                renderSoundPicker()
                showFeedback("Alarm sound set to ${option.label}.", isError = false)
            }

            rowBinding.btnPreviewSound.setOnClickListener {
                if (isPreviewing) {
                    stopSoundPreview()
                } else {
                    if (option == AlarmSoundOption.CUSTOM && customUri.isBlank()) {
                        pickCustomAudio.launch(arrayOf("audio/*"))
                        return@setOnClickListener
                    }
                    previewingSoundId = option.id
                    renderSoundPicker()
                    previewSoundEngine.playPreview(
                        option = option,
                        customUriString = customUri,
                        durationMs = if (option == AlarmSoundOption.DEFAULT_TRACK) 7_000L else 3_200L
                    ) {
                        runOnUiThread {
                            if (previewingSoundId == option.id) {
                                previewingSoundId = null
                                renderSoundPicker()
                            }
                        }
                    }
                }
            }

            binding.layoutSoundList.addView(rowBinding.root)
        }
    }

    private fun stopSoundPreview() {
        if (::previewSoundEngine.isInitialized) {
            previewSoundEngine.stop()
        }
        if (previewingSoundId != null) {
            previewingSoundId = null
            if (::binding.isInitialized) {
                renderSoundPicker()
            }
        }
    }

    private fun resolveDisplayName(uri: Uri): String? {
        return try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) cursor.getString(idx) else null
                } else {
                    null
                }
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun refreshLastAlertText() {
        val (title, timeMs) = AlarmPrefs.getLastAlertSummary(this)
        val (fcmTitle, fcmTimeMs) = AlarmPrefs.getLastFcmPushSummary(this)
        val fmt = SimpleDateFormat("dd MMM, hh:mm:ss a", Locale.getDefault())
        val alertLine = if (timeMs <= 0L) {
            "Last alarm: none yet"
        } else {
            "Last alarm: $title (${fmt.format(Date(timeMs))})"
        }
        val fcmLine = if (fcmTimeMs <= 0L) {
            "Last FCM push: none received yet"
        } else {
            "Last FCM push: $fcmTitle (${fmt.format(Date(fcmTimeMs))})"
        }
        binding.tvLastAlert.text = "$alertLine\n$fcmLine"
    }

    private fun getPermissionStates(): List<Boolean> {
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
        return listOf(notifOk, batteryOk, fullScreenOk, exactAlarmOk)
    }

    private fun handleNotificationPermissionToggle() {
        val notifGranted = getPermissionStates()[0]
        if (!notifGranted && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestNotifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            openAppNotificationSettings()
        }
    }

    private fun refreshPermissionSummary() {
        val (notifOk, batteryOk, fullScreenOk, exactAlarmOk) = getPermissionStates()
        val grantedCount = listOf(notifOk, batteryOk, fullScreenOk, exactAlarmOk).count { it }

        updatingPermSwitches = true
        binding.swPermNotifications.isChecked = notifOk
        binding.swPermBattery.isChecked = batteryOk
        binding.swPermFullScreen.isChecked = fullScreenOk
        binding.swPermExactAlarm.isChecked = exactAlarmOk

        binding.tvPermSummary.text = if (grantedCount == 4) {
            "All 4 alarm permissions are ON. Your phone is ready."
        } else {
            "$grantedCount of 4 enabled — toggle on the remaining items below."
        }

        permDialogBinding?.let { dlg ->
            dlg.dlgSwNotif.isChecked = notifOk
            dlg.dlgSwBattery.isChecked = batteryOk
            dlg.dlgSwFullScreen.isChecked = fullScreenOk
            dlg.dlgSwExactAlarm.isChecked = exactAlarmOk
            dlg.dlgBtnEnableNext.text = if (grantedCount == 4) "Done" else "Enable next"
        }
        updatingPermSwitches = false
    }

    private fun maybePromptPermissionsUpfront() {
        if (permPromptShownThisLaunch) return
        val states = getPermissionStates()
        if (states.all { it }) return
        permPromptShownThisLaunch = true

        val dlgBinding = DialogPermissionsSetupBinding.inflate(layoutInflater)
        permDialogBinding = dlgBinding

        val dialog = AlertDialog.Builder(this)
            .setView(dlgBinding.root)
            .setCancelable(true)
            .create()
        activePermDialog = dialog

        refreshPermissionSummary()

        dlgBinding.dlgSwNotif.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            handleNotificationPermissionToggle()
        }
        dlgBinding.dlgSwBattery.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            requestBatteryOptimizationExemption()
        }
        dlgBinding.dlgSwFullScreen.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            openFullScreenIntentSettings()
        }
        dlgBinding.dlgSwExactAlarm.setOnCheckedChangeListener { _, _ ->
            if (updatingPermSwitches) return@setOnCheckedChangeListener
            openExactAlarmSettings()
        }

        dlgBinding.dlgBtnLater.setOnClickListener {
            dialog.dismiss()
        }

        dlgBinding.dlgBtnEnableNext.setOnClickListener {
            val (notifOk, batteryOk, fullScreenOk, exactAlarmOk) = getPermissionStates()
            when {
                !notifOk -> handleNotificationPermissionToggle()
                !batteryOk -> requestBatteryOptimizationExemption()
                !fullScreenOk -> openFullScreenIntentSettings()
                !exactAlarmOk -> openExactAlarmSettings()
                else -> dialog.dismiss()
            }
        }

        dialog.setOnDismissListener {
            activePermDialog = null
            permDialogBinding = null
            refreshPermissionSummary()
        }
        dialog.show()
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
                // Fall through
            }
        }
        Toast.makeText(this, "Automatically allowed on this Android version.", Toast.LENGTH_SHORT).show()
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
        Toast.makeText(this, "Automatically allowed on this Android version.", Toast.LENGTH_SHORT).show()
    }

    companion object {
        private const val POLL_INTERVAL_MS = 10_000L
    }
}
