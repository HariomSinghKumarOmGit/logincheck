package com.loginauto.alarm

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.min
import kotlin.math.sin
import kotlin.random.Random

enum class AlarmSoundOption(
    val id: String,
    val label: String,
    val description: String
) {
    DEFAULT_TRACK("default_track", "One little pigeon (Default)", "Your bundled default alarm track"),
    SYSTEM("system", "Phone default alarm", "Your device's built-in alarm ringtone"),
    HOOTER("hooter", "Industrial hooter", "Loud dual-tone factory horn (matches web)"),
    POLICE("police", "Police siren", "Fast alternating wail & hi-lo siren sweep"),
    RADIATION("radiation", "Radiation alert", "Geiger clicks + nuclear klaxon pulse"),
    ROOSTER("rooster", "Rooster crow", "Piercing morning cock-a-doodle-doo crow"),
    PEACOCK("peacock", "Peacock call", "Loud echoing peacock horn screech"),
    SCREAM("scream", "Screaming alarm", "Intense rising/falling vocal shriek siren"),
    TRUMPET("trumpet", "Trumpet fanfare", "Brassy reveille bugle wake-up blast"),
    PIGEON("pigeon", "Little pigeon (synth)", "Rapid cooing pigeon warble alarm"),
    CUSTOM("custom", "Custom audio file", "Any MP3, WAV, or OGG from your phone");

    companion object {
        fun fromId(raw: String?): AlarmSoundOption {
            return entries.firstOrNull { it.id == raw } ?: DEFAULT_TRACK
        }
    }
}

/**
 * Pure-Kotlin PCM alarm sound engine + system/custom URI player.
 * Uses AudioAttributes.USAGE_ALARM so every sound rings loudly even in silent/vibrate mode.
 */
class AlarmSoundEngine(private val context: Context) {

    private var audioTrack: AudioTrack? = null
    private var mediaPlayer: MediaPlayer? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private var previewStopRunnable: Runnable? = null

    fun playLoop(option: AlarmSoundOption, customUriString: String?) {
        stop()
        when (option) {
            AlarmSoundOption.DEFAULT_TRACK -> {
                // Play bundled MP3 via AssetFileDescriptor (far more reliable than android.resource:// URI)
                if (!playRawResource(R.raw.pigeon_default_alarm, loop = true)) {
                    // Fallback to loud pure-PCM hooter if MediaPlayer ever fails on a device
                    playSynthesized(AlarmSoundOption.HOOTER, loop = true)
                }
            }
            AlarmSoundOption.SYSTEM -> {
                if (!playUri(resolveSystemAlarmUri(), loop = true)) {
                    playSynthesized(AlarmSoundOption.HOOTER, loop = true)
                }
            }
            AlarmSoundOption.CUSTOM -> {
                val uri = customUriString?.takeIf { it.isNotBlank() }?.let {
                    try {
                        Uri.parse(it)
                    } catch (_: Throwable) {
                        null
                    }
                }
                if (uri == null || !playUri(uri, loop = true)) {
                    if (!playRawResource(R.raw.pigeon_default_alarm, loop = true)) {
                        playSynthesized(AlarmSoundOption.HOOTER, loop = true)
                    }
                }
            }
            else -> playSynthesized(option, loop = true)
        }
    }

    fun playPreview(option: AlarmSoundOption, customUriString: String?, durationMs: Long = 3_200L, onFinished: (() -> Unit)? = null) {
        playLoop(option, customUriString)
        val stopRun = Runnable {
            stop()
            onFinished?.invoke()
        }
        previewStopRunnable = stopRun
        mainHandler.postDelayed(stopRun, durationMs)
    }

    fun stop() {
        previewStopRunnable?.let { mainHandler.removeCallbacks(it) }
        previewStopRunnable = null

        try {
            audioTrack?.let { track ->
                if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                    track.stop()
                }
                track.release()
            }
        } catch (_: Throwable) {
            // Ignore release errors
        }
        audioTrack = null

        try {
            mediaPlayer?.let { mp ->
                if (mp.isPlaying) mp.stop()
                mp.reset()
                mp.release()
            }
        } catch (_: Throwable) {
            // Ignore release errors
        }
        mediaPlayer = null
    }

    private fun resolveSystemAlarmUri(): Uri? {
        return RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
    }

    private fun alarmAudioAttributes(): AudioAttributes {
        return AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
    }

    private fun playRawResource(resId: Int, loop: Boolean): Boolean {
        return try {
            val afd = context.resources.openRawResourceFd(resId) ?: return false
            val mp = MediaPlayer()
            try {
                mp.setAudioAttributes(alarmAudioAttributes())
                mp.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
                afd.close()
                mp.isLooping = loop
                mp.setVolume(1.0f, 1.0f)
                mp.prepare()
                mp.start()
                mediaPlayer = mp
                true
            } catch (t: Throwable) {
                try {
                    afd.close()
                } catch (_: Throwable) {
                }
                try {
                    mp.release()
                } catch (_: Throwable) {
                }
                false
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun playUri(uri: Uri?, loop: Boolean): Boolean {
        if (uri == null) return false
        return try {
            mediaPlayer = MediaPlayer().apply {
                setAudioAttributes(alarmAudioAttributes())
                setDataSource(context, uri)
                isLooping = loop
                setVolume(1.0f, 1.0f)
                prepare()
                start()
            }
            true
        } catch (_: Throwable) {
            try {
                mediaPlayer?.release()
            } catch (_: Throwable) {
                // Ignore
            }
            mediaPlayer = null
            false
        }
    }

    private fun playSynthesized(option: AlarmSoundOption, loop: Boolean) {
        val pcm = synthesizePcm(option)
        val byteCount = pcm.size * 2
        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()

        try {
            val track = AudioTrack.Builder()
                .setAudioAttributes(alarmAudioAttributes())
                .setAudioFormat(format)
                .setBufferSizeInBytes(byteCount)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()

            track.write(pcm, 0, pcm.size)
            if (loop) {
                track.setLoopPoints(0, pcm.size, -1)
            }
            track.setVolume(AudioTrack.getMaxVolume())
            track.play()
            audioTrack = track
        } catch (_: Throwable) {
            playUri(resolveSystemAlarmUri(), loop = loop)
        }
    }

    companion object {
        private const val SAMPLE_RATE = 22_050

        fun synthesizePcm(option: AlarmSoundOption): ShortArray {
            return when (option) {
                AlarmSoundOption.HOOTER -> genHooter()
                AlarmSoundOption.POLICE -> genPoliceSiren()
                AlarmSoundOption.RADIATION -> genRadiationAlert()
                AlarmSoundOption.ROOSTER -> genRoosterCrow()
                AlarmSoundOption.PEACOCK -> genPeacockCall()
                AlarmSoundOption.SCREAM -> genScreamingAlarm()
                AlarmSoundOption.TRUMPET -> genTrumpetFanfare()
                AlarmSoundOption.PIGEON -> genPigeonAlarm()
                else -> genHooter()
            }
        }

        private fun toShortArray(buffer: DoubleArray): ShortArray {
            val out = ShortArray(buffer.size)
            for (i in buffer.indices) {
                val clamped = buffer[i].coerceIn(-1.0, 1.0)
                out[i] = (clamped * 32_767.0).toInt().toShort()
            }
            return out
        }

        private fun genHooter(): ShortArray {
            val samples = DoubleArray((SAMPLE_RATE * 1.4).toInt())
            var phase = 0.0
            for (i in samples.indices) {
                val t = i.toDouble() / SAMPLE_RATE
                val freq: Double
                val env: Double
                when {
                    t < 0.45 -> {
                        val p = t / 0.45
                        freq = 620.0 + (780.0 - 620.0) * p
                        env = min(1.0, t / 0.025) * min(1.0, (0.45 - t) / 0.04)
                    }
                    t in 0.55..1.10 -> {
                        val lt = t - 0.55
                        val p = lt / 0.55
                        freq = 780.0 + (520.0 - 780.0) * p
                        env = min(1.0, lt / 0.025) * min(1.0, (0.55 - lt) / 0.04)
                    }
                    else -> {
                        freq = 0.0
                        env = 0.0
                    }
                }
                if (freq > 0.0) {
                    phase += 2.0 * PI * freq / SAMPLE_RATE
                    val sq = if (sin(phase) >= 0.0) 0.65 else -0.65
                    val sub = sin(phase * 0.5) * 0.35
                    samples[i] = (sq + sub) * 0.85 * env
                }
            }
            return toShortArray(samples)
        }

        private fun genPoliceSiren(): ShortArray {
            val samples = DoubleArray((SAMPLE_RATE * 1.6).toInt())
            var phase = 0.0
            for (i in samples.indices) {
                val t = i.toDouble() / SAMPLE_RATE
                val freq = if (t < 0.8) {
                    // Rapid wail sweep
                    650.0 + 750.0 * (0.5 - 0.5 * kotlin.math.cos(2.0 * PI * t / 0.8))
                } else {
                    // Alternating hi-lo police horn
                    if (((t - 0.8) / 0.2).toInt() % 2 == 0) 960.0 else 720.0
                }
                phase += 2.0 * PI * freq / SAMPLE_RATE
                val horn = 0.65 * sin(phase) + 0.25 * sin(phase * 2.0) + 0.1 * sin(phase * 3.0)
                samples[i] = horn * 0.9
            }
            return toShortArray(samples)
        }

        private fun genRadiationAlert(): ShortArray {
            val samples = DoubleArray((SAMPLE_RATE * 1.8).toInt())
            val rng = Random(42)
            var phase = 0.0
            var clickLeft = 0
            for (i in samples.indices) {
                val t = i.toDouble() / SAMPLE_RATE
                // Tense nuclear klaxon pulse (on 0.35s, off 0.15s)
                val cyclePos = t % 0.45
                var sig = 0.0
                if (cyclePos < 0.30) {
                    val p = cyclePos / 0.30
                    val freq = 880.0 - 260.0 * p
                    phase += 2.0 * PI * freq / SAMPLE_RATE
                    val env = min(1.0, cyclePos / 0.015) * min(1.0, (0.30 - cyclePos) / 0.03)
                    val klaxon = if (sin(phase) >= 0) 0.55 else -0.55
                    sig += (klaxon + 0.3 * sin(phase * 1.5)) * env * 0.72
                }
                // Geiger counter crackles layered on top
                if (clickLeft > 0) {
                    sig += (rng.nextDouble() * 2.0 - 1.0) * 0.65 * (clickLeft / 18.0)
                    clickLeft -= 1
                } else if (rng.nextDouble() < 0.0045) {
                    clickLeft = 18
                }
                samples[i] = sig
            }
            return toShortArray(samples)
        }

        private fun genRoosterCrow(): ShortArray {
            // Classic 4-syllable "cock-a-doodle-DOOOOO!"
            val samples = DoubleArray((SAMPLE_RATE * 2.2).toInt())
            var phase = 0.0
            for (i in samples.indices) {
                val t = i.toDouble() / SAMPLE_RATE
                val freq: Double
                val env: Double
                when {
                    t in 0.05..0.24 -> {
                        val lt = (t - 0.05) / 0.19
                        freq = 900.0 + 380.0 * lt
                        env = sin(PI * lt)
                    }
                    t in 0.30..0.44 -> {
                        val lt = (t - 0.30) / 0.14
                        freq = 1150.0 + 180.0 * lt
                        env = sin(PI * lt) * 0.9
                    }
                    t in 0.50..0.68 -> {
                        val lt = (t - 0.50) / 0.18
                        freq = 1280.0 - 200.0 * lt
                        env = sin(PI * lt)
                    }
                    t in 0.74..1.72 -> {
                        val lt = (t - 0.74) / 0.98
                        val vibrato = 55.0 * sin(2.0 * PI * 18.0 * lt)
                        freq = 1480.0 - 420.0 * lt + vibrato
                        env = min(1.0, lt / 0.08) * min(1.0, (1.0 - lt) / 0.22)
                    }
                    else -> {
                        freq = 0.0
                        env = 0.0
                    }
                }
                if (freq > 0.0) {
                    phase += 2.0 * PI * freq / SAMPLE_RATE
                    // Nasal, squawky rooster harmonics
                    val squawk = 0.45 * sin(phase) +
                        0.32 * sin(phase * 2.0) +
                        0.20 * sin(phase * 3.0) +
                        0.10 * sin(phase * 4.0)
                    samples[i] = squawk * env * 0.90
                }
            }
            return toShortArray(samples)
        }

        private fun genPeacockCall(): ShortArray {
            // Loud echoing peacock "may-OW! may-OW!"
            val samples = DoubleArray((SAMPLE_RATE * 2.3).toInt())
            var phase = 0.0
            for (i in samples.indices) {
                val t = i.toDouble() / SAMPLE_RATE
                val local = when {
                    t in 0.06..0.95 -> (t - 0.06) / 0.89
                    t in 1.15..2.05 -> (t - 1.15) / 0.90
                    else -> -1.0
                }
                if (local >= 0.0) {
                    // Slides up then sharp screeching drop
                    val freq = if (local < 0.35) {
                        780.0 + 720.0 * (local / 0.35)
                    } else {
                        1500.0 - 520.0 * ((local - 0.35) / 0.65)
                    } + 35.0 * sin(2.0 * PI * 11.0 * local)
                    phase += 2.0 * PI * freq / SAMPLE_RATE
                    val env = min(1.0, local / 0.06) * min(1.0, (1.0 - local) / 0.18)
                    val horn = 0.42 * sin(phase) +
                        0.35 * sin(phase * 2.0) +
                        0.25 * sin(phase * 3.0) -
                        0.12 * sin(phase * 5.0)
                    samples[i] = horn * env * 0.88
                }
            }
            return toShortArray(samples)
        }

        private fun genScreamingAlarm(): ShortArray {
            // Piercing chaotic vocal-style shriek sweep
            val samples = DoubleArray((SAMPLE_RATE * 1.5).toInt())
            var phase = 0.0
            for (i in samples.indices) {
                val t = i.toDouble() / SAMPLE_RATE
                val wavePos = t % 0.75
                val p = wavePos / 0.75
                val baseFreq = if (p < 0.45) {
                    580.0 + 1_350.0 * (p / 0.45)
                } else {
                    1_930.0 - 1_100.0 * ((p - 0.45) / 0.55)
                }
                val jitter = 95.0 * sin(2.0 * PI * 28.0 * t)
                phase += 2.0 * PI * (baseFreq + jitter) / SAMPLE_RATE
                val raw = 0.5 * sin(phase) + 0.35 * sin(phase * 2.0) + 0.25 * sin(phase * 3.0)
                // Soft clip for screaming edge
                val clipped = raw / (1.0 + 0.5 * abs(raw))
                val env = min(1.0, wavePos / 0.03) * min(1.0, (0.75 - wavePos) / 0.04)
                samples[i] = clipped * env * 1.0
            }
            return toShortArray(samples)
        }

        private fun genTrumpetFanfare(): ShortArray {
            // Classic reveille-style brass bugle call!
            val notes = listOf(
                Triple(0.00, 0.16, 392.00), // G4
                Triple(0.18, 0.16, 523.25), // C5
                Triple(0.36, 0.14, 659.25), // E5
                Triple(0.52, 0.14, 523.25), // C5
                Triple(0.68, 0.16, 659.25), // E5
                Triple(0.86, 0.52, 783.99), // G5 (long blast!)
                Triple(1.48, 0.16, 659.25), // E5
                Triple(1.66, 0.48, 783.99)  // G5 (final blast!)
            )
            val totalSamples = (SAMPLE_RATE * 2.35).toInt()
            val samples = DoubleArray(totalSamples)
            for ((startSec, durSec, freq) in notes) {
                val startIdx = (startSec * SAMPLE_RATE).toInt()
                val endIdx = min(totalSamples, ((startSec + durSec) * SAMPLE_RATE).toInt())
                var phase = 0.0
                for (i in startIdx until endIdx) {
                    val lt = (i - startIdx).toDouble() / SAMPLE_RATE
                    val env = min(1.0, lt / 0.018) * exp(-lt * 1.6) * min(1.0, (durSec - lt) / 0.03)
                    val vib = 4.0 * sin(2.0 * PI * 6.0 * lt)
                    phase += 2.0 * PI * (freq + vib) / SAMPLE_RATE
                    // Bright brassy trumpet harmonics
                    val brass = 0.40 * sin(phase) +
                        0.32 * sin(phase * 2.0) +
                        0.22 * sin(phase * 3.0) +
                        0.14 * sin(phase * 4.0) +
                        0.08 * sin(phase * 5.0)
                    samples[i] = brass * env * 0.92
                }
            }
            return toShortArray(samples)
        }

        private fun genPigeonAlarm(): ShortArray {
            // Rapid cute cooing pigeon "coo-ROO-coo-coo!"
            val coos = listOf(
                Triple(0.05, 0.22, 430.0 to 520.0),
                Triple(0.32, 0.28, 540.0 to 460.0),
                Triple(0.68, 0.16, 460.0 to 510.0),
                Triple(0.88, 0.16, 480.0 to 540.0),
                Triple(1.12, 0.34, 560.0 to 420.0)
            )
            val totalSamples = (SAMPLE_RATE * 1.75).toInt()
            val samples = DoubleArray(totalSamples)
            for ((startSec, durSec, range) in coos) {
                val (f1, f2) = range
                val startIdx = (startSec * SAMPLE_RATE).toInt()
                val endIdx = min(totalSamples, ((startSec + durSec) * SAMPLE_RATE).toInt())
                var phase = 0.0
                for (i in startIdx until endIdx) {
                    val lt = (i - startIdx).toDouble() / SAMPLE_RATE
                    val p = lt / durSec
                    val freq = f1 + (f2 - f1) * p
                    // Soft rapid throat trill / warble
                    val trill = 0.65 + 0.35 * sin(2.0 * PI * 26.0 * lt)
                    val env = sin(PI * p) * trill
                    phase += 2.0 * PI * freq / SAMPLE_RATE
                    val coo = 0.78 * sin(phase) + 0.22 * sin(phase * 2.0)
                    samples[i] = coo * env * 0.95
                }
            }
            return toShortArray(samples)
        }
    }
}
