package com.loginauto.alarm

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

class AlarmForegroundService : Service() {

    private var mediaPlayer: MediaPlayer? = null
    private var vibrator: Vibrator? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private val autoStopHandler = Handler(Looper.getMainLooper())
    private var currentPayload: AlarmPayload? = null

    private val autoStopRunnable = Runnable {
        stopRingingAndFinish()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureAlarmChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                AlarmScheduler.cancelSnooze(this)
                stopRingingAndFinish()
                return START_NOT_STICKY
            }

            ACTION_SNOOZE -> {
                val payload = currentPayload ?: AlarmPayload.fromIntent(intent)
                AlarmScheduler.scheduleSnooze(this, payload, SNOOZE_MINUTES)
                Toast.makeText(this, "Alarm snoozed for $SNOOZE_MINUTES minutes", Toast.LENGTH_SHORT).show()
                stopRingingAndFinish()
                return START_NOT_STICKY
            }

            else -> {
                val payload = AlarmPayload.fromIntent(intent)
                currentPayload = payload
                isRinging = true

                val notification = buildAlarmNotification(payload)
                val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                } else {
                    0
                }
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgType)

                acquireWakeLock()
                startAlarmSound()
                startVibration()
                launchAlarmScreen(payload)

                autoStopHandler.removeCallbacks(autoStopRunnable)
                autoStopHandler.postDelayed(autoStopRunnable, AUTO_STOP_TIMEOUT_MS)

                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        autoStopHandler.removeCallbacks(autoStopRunnable)
        stopAlarmSound()
        stopVibration()
        releaseWakeLock()
        isRinging = false
        super.onDestroy()
    }

    private fun stopRingingAndFinish() {
        isRinging = false
        autoStopHandler.removeCallbacks(autoStopRunnable)
        stopAlarmSound()
        stopVibration()
        releaseWakeLock()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        stopSelf()
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "LoginAutoAlarm::AlarmRingWakeLock"
        ).apply {
            setReferenceCounted(false)
            acquire(AUTO_STOP_TIMEOUT_MS + 10_000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Throwable) {
            // Ignore double release
        }
        wakeLock = null
    }

    private fun resolveAlarmUri(): Uri? {
        return RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
    }

    private fun startAlarmSound() {
        stopAlarmSound()
        val uri = resolveAlarmUri() ?: return

        try {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            mediaPlayer = MediaPlayer().apply {
                setAudioAttributes(attrs)
                setDataSource(this@AlarmForegroundService, uri)
                isLooping = true
                setVolume(1.0f, 1.0f)
                prepare()
                start()
            }
        } catch (_: Throwable) {
            // Fallback to notification tone if alarm URI failed
            try {
                val fallback = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                if (fallback != null && fallback != uri) {
                    val attrs = AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                    mediaPlayer = MediaPlayer().apply {
                        setAudioAttributes(attrs)
                        setDataSource(this@AlarmForegroundService, fallback)
                        isLooping = true
                        setVolume(1.0f, 1.0f)
                        prepare()
                        start()
                    }
                }
            } catch (_: Throwable) {
                // Keep vibrating and showing full-screen alarm even if audio is blocked
            }
        }
    }

    private fun stopAlarmSound() {
        try {
            mediaPlayer?.let { mp ->
                if (mp.isPlaying) mp.stop()
                mp.reset()
                mp.release()
            }
        } catch (_: Throwable) {
            // Ignore cleanup exceptions
        }
        mediaPlayer = null
    }

    private fun startVibration() {
        if (!AlarmPrefs.isVibrateEnabled(this)) return
        stopVibration()

        val vib = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager
            vm.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
        }
        vibrator = vib

        val pattern = longArrayOf(0L, 800L, 400L, 800L, 400L)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vib.vibrate(VibrationEffect.createWaveform(pattern, 0))
        } else {
            @Suppress("DEPRECATION")
            vib.vibrate(pattern, 0)
        }
    }

    private fun stopVibration() {
        try {
            vibrator?.cancel()
        } catch (_: Throwable) {
            // Ignore
        }
        vibrator = null
    }

    private fun buildAlarmNotification(payload: AlarmPayload): Notification {
        val fullScreenIntent = Intent(this, AlarmActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            payload.putInto(this)
        }
        val fullScreenPi = PendingIntent.getActivity(
            this,
            1001,
            fullScreenIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, AlarmForegroundService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPi = PendingIntent.getService(
            this,
            1002,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val snoozeIntent = Intent(this, AlarmForegroundService::class.java).apply {
            action = ACTION_SNOOZE
            payload.putInto(this)
        }
        val snoozePi = PendingIntent.getService(
            this,
            1003,
            snoozeIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, ALARM_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_alarm_bell)
            .setContentTitle(payload.title)
            .setContentText(payload.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(payload.body))
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setSound(null)
            .setContentIntent(fullScreenPi)
            .setFullScreenIntent(fullScreenPi, true)
            .addAction(R.drawable.ic_stop, "STOP", stopPi)
            .addAction(R.drawable.ic_alarm_bell, "SNOOZE ${SNOOZE_MINUTES}M", snoozePi)
            .build()
    }

    private fun launchAlarmScreen(payload: AlarmPayload) {
        val intent = Intent(this, AlarmActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            payload.putInto(this)
        }
        try {
            startActivity(intent)
        } catch (_: Throwable) {
            // On locked screen / background restrictions, full-screen intent notification handles display
        }
    }

    companion object {
        const val ALARM_CHANNEL_ID = "refill_alarm_channel"
        const val ACTION_START = "com.loginauto.alarm.ACTION_START_ALARM"
        const val ACTION_STOP = "com.loginauto.alarm.ACTION_STOP_ALARM"
        const val ACTION_SNOOZE = "com.loginauto.alarm.ACTION_SNOOZE_ALARM"
        const val NOTIFICATION_ID = 9001
        const val SNOOZE_MINUTES = 5
        private const val AUTO_STOP_TIMEOUT_MS = 3 * 60 * 1000L

        @Volatile
        var isRinging: Boolean = false
            private set

        fun ensureAlarmChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val existing = nm.getNotificationChannel(ALARM_CHANNEL_ID)
            if (existing != null) return

            val channel = NotificationChannel(
                ALARM_CHANNEL_ID,
                context.getString(R.string.alarm_channel_name),
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = context.getString(R.string.alarm_channel_desc)
                enableVibration(true)
                enableLights(true)
                setBypassDnd(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                // Sound is looped directly by MediaPlayer on USAGE_ALARM so it never cuts off
                setSound(null, null)
            }
            nm.createNotificationChannel(channel)
        }

        fun startAlarm(context: Context, payload: AlarmPayload, allowDuplicate: Boolean = false) {
            if (!AlarmPrefs.recordAndCheckShouldRing(context, payload, allowDuplicate)) {
                return
            }
            ensureAlarmChannel(context)
            val intent = Intent(context, AlarmForegroundService::class.java).apply {
                action = ACTION_START
                payload.putInto(this)
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun stopAlarm(context: Context) {
            AlarmScheduler.cancelSnooze(context)
            val intent = Intent(context, AlarmForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }

        fun snoozeAlarm(context: Context, payload: AlarmPayload) {
            val intent = Intent(context, AlarmForegroundService::class.java).apply {
                action = ACTION_SNOOZE
                payload.putInto(this)
            }
            context.startService(intent)
        }
    }
}
