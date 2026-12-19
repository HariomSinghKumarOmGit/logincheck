package com.loginauto.alarm

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.ProgressBar
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

data class AppUpdateInfo(
    val versionCode: Int,
    val versionName: String,
    val downloadUrl: String,
    val releaseNotes: String
)

object AppUpdater {

    const val VERSION_JSON_URL =
        "https://github.com/HariomSinghKumarOmGit/logincheck/releases/download/latest/version.json"

    fun checkForUpdate(
        activity: Activity,
        silentIfUpToDate: Boolean,
        onStatus: ((String) -> Unit)? = null
    ) {
        if (!silentIfUpToDate) {
            onStatus?.invoke("Checking for updates...")
        }
        thread {
            val result = fetchUpdateInfo()
            activity.runOnUiThread {
                if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread

                val info = result.getOrNull()
                if (info == null) {
                    val msg = result.exceptionOrNull()?.message ?: "Could not check updates."
                    if (!silentIfUpToDate) {
                        onStatus?.invoke("Update check failed: $msg")
                        Toast.makeText(activity, "Update check failed: $msg", Toast.LENGTH_SHORT).show()
                    }
                    return@runOnUiThread
                }

                if (info.versionCode > BuildConfig.VERSION_CODE) {
                    onStatus?.invoke("Update available: v${info.versionName} (build ${info.versionCode})")
                    showUpdateDialog(activity, info)
                } else {
                    onStatus?.invoke("Up to date: v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})")
                    if (!silentIfUpToDate) {
                        Toast.makeText(
                            activity,
                            "You are on the latest version (v${BuildConfig.VERSION_NAME}).",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            }
        }
    }

    private fun fetchUpdateInfo(): Result<AppUpdateInfo> {
        var conn: HttpURLConnection? = null
        return try {
            val url = URL("$VERSION_JSON_URL?t=${System.currentTimeMillis()}")
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = true
                connectTimeout = 10_000
                readTimeout = 10_000
                setRequestProperty("Cache-Control", "no-store")
                setRequestProperty("Accept", "application/json")
            }
            val code = conn.responseCode
            if (code !in 200..299) {
                return Result.failure(Exception("HTTP $code"))
            }
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            val json = JSONObject(body)
            val versionCode = json.optInt("versionCode", 0)
            val versionName = json.optString("versionName", "").ifBlank { "$versionCode" }
            val downloadUrl = json.optString("downloadUrl", "").trim()
            val notes = json.optString("releaseNotes", "").ifBlank { "Bug fixes and improvements." }

            if (versionCode <= 0 || downloadUrl.isBlank()) {
                return Result.failure(Exception("Invalid version.json"))
            }
            Result.success(AppUpdateInfo(versionCode, versionName, downloadUrl, notes))
        } catch (t: Throwable) {
            Result.failure(t)
        } finally {
            conn?.disconnect()
        }
    }

    private fun showUpdateDialog(activity: Activity, info: AppUpdateInfo) {
        val message = buildString {
            appendLine("Current: v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})")
            appendLine("Latest: v${info.versionName} (build ${info.versionCode})")
            appendLine()
            append(info.releaseNotes)
        }

        AlertDialog.Builder(activity)
            .setTitle("App update available")
            .setMessage(message)
            .setPositiveButton("Update now") { _, _ ->
                if (!ensureInstallPermission(activity)) {
                    Toast.makeText(
                        activity,
                        "Allow 'Install unknown apps' for Refill Monitor, then tap Update again.",
                        Toast.LENGTH_LONG
                    ).show()
                    return@setPositiveButton
                }
                downloadAndInstall(activity, info)
            }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun ensureInstallPermission(activity: Activity): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
        return if (activity.packageManager.canRequestPackageInstalls()) {
            true
        } else {
            try {
                val intent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}")
                )
                activity.startActivity(intent)
            } catch (_: Throwable) {
                // Ignore if OEM blocks settings intent
            }
            false
        }
    }

    private fun downloadAndInstall(activity: Activity, info: AppUpdateInfo) {
        val pad = (20 * activity.resources.displayMetrics.density).toInt()
        val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }
        val statusText = TextView(activity).apply {
            text = "Downloading v${info.versionName}..."
            setTextColor(ContextCompat.getColor(activity, R.color.text_primary))
            textSize = 14f
        }
        val progressBar = ProgressBar(
            activity,
            null,
            android.R.attr.progressBarStyleHorizontal
        ).apply {
            isIndeterminate = true
            max = 100
            setPadding(0, pad / 2, 0, 0)
        }
        container.addView(statusText)
        container.addView(progressBar)

        val progressDialog = AlertDialog.Builder(activity)
            .setTitle("Downloading update")
            .setView(container)
            .setCancelable(false)
            .create()
        progressDialog.show()

        thread {
            var conn: HttpURLConnection? = null
            try {
                val updatesDir = File(activity.cacheDir, "updates").apply { mkdirs() }
                val apkFile = File(updatesDir, "LoginAuto-Alarm-update.apk")
                if (apkFile.exists()) apkFile.delete()

                val url = URL(info.downloadUrl)
                conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = true
                    connectTimeout = 15_000
                    readTimeout = 60_000
                }
                val code = conn.responseCode
                if (code !in 200..299) {
                    throw Exception("Download failed (HTTP $code)")
                }

                val totalBytes = conn.contentLength.toLong()
                var downloadedBytes = 0L
                conn.inputStream.use { input ->
                    FileOutputStream(apkFile).use { output ->
                        val buffer = ByteArray(16 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                            downloadedBytes += read
                            if (totalBytes > 0L) {
                                val pct = ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
                                activity.runOnUiThread {
                                    progressBar.isIndeterminate = false
                                    progressBar.progress = pct
                                    statusText.text = "Downloading v${info.versionName}... $pct%"
                                }
                            }
                        }
                        output.flush()
                    }
                }

                activity.runOnUiThread {
                    progressDialog.dismiss()
                    if (!activity.isFinishing && !activity.isDestroyed) {
                        launchInstaller(activity, apkFile)
                    }
                }
            } catch (t: Throwable) {
                activity.runOnUiThread {
                    progressDialog.dismiss()
                    Toast.makeText(
                        activity,
                        "Update download failed: ${t.message ?: "Network error"}",
                        Toast.LENGTH_LONG
                    ).show()
                }
            } finally {
                conn?.disconnect()
            }
        }
    }

    private fun launchInstaller(context: Context, apkFile: File) {
        try {
            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile
            )
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        } catch (t: Throwable) {
            Toast.makeText(
                context,
                "Could not launch installer: ${t.message ?: "Unknown error"}",
                Toast.LENGTH_LONG
            ).show()
        }
    }
}
