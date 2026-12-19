package com.loginauto.alarm

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

data class MonitorConfigData(
    val ids: List<String>,
    val amount: Int,
    val intervalSeconds: Int
)

data class CheckLogItem(
    val id: String,
    val cycle: Int,
    val playerId: String,
    val amount: Int,
    val outcome: String,
    val message: String,
    val source: String,
    val timestamp: String
)

data class LatestAlertData(
    val alertId: String,
    val playerId: String,
    val amount: Int,
    val message: String,
    val timestamp: String
)

data class MonitorSnapshotData(
    val dbConfigured: Boolean,
    val cloudEnabled: Boolean,
    val hasCloudSession: Boolean,
    val hasCloudCredentials: Boolean,
    val loginHint: String?,
    val lastLoginAt: String?,
    val nextReloginAt: String?,
    val autoReloginIntervalMinutes: Int,
    val lastSource: String?,
    val currentPlayerId: String?,
    val cycleCount: Int,
    val alertCount: Int,
    val lastCycleAt: String?,
    val lastError: String?,
    val latestAlert: LatestAlertData?,
    val config: MonitorConfigData,
    val logs: List<CheckLogItem>
)

data class ApiCallResult(
    val ok: Boolean,
    val snapshot: MonitorSnapshotData? = null,
    val dispatchTriggered: Boolean? = null,
    val dispatchMessage: String? = null,
    val error: String? = null
)

object MonitorApiClient {

    fun fetchSnapshot(baseUrl: String): ApiCallResult {
        return executeRequest(baseUrl, "GET", null)
    }

    fun updateConfig(baseUrl: String, ids: List<String>, amount: Int, intervalSeconds: Int): ApiCallResult {
        val body = JSONObject().apply {
            put("action", "update_config")
            put("ids", JSONArray(ids))
            put("amount", amount)
            put("intervalSeconds", intervalSeconds)
        }
        return executeRequest(baseUrl, "POST", body)
    }

    fun setCloudEnabled(baseUrl: String, enabled: Boolean): ApiCallResult {
        val body = JSONObject().apply {
            put("action", "set_cloud_enabled")
            put("cloudEnabled", enabled)
        }
        return executeRequest(baseUrl, "POST", body)
    }

    fun triggerGitHub(baseUrl: String): ApiCallResult {
        val body = JSONObject().apply {
            put("action", "trigger_github")
        }
        return executeRequest(baseUrl, "POST", body)
    }

    fun saveCredentials(baseUrl: String, loginId: String, password: String): ApiCallResult {
        val body = JSONObject().apply {
            put("action", "save_credentials")
            put("loginId", loginId)
            put("password", password)
        }
        return executeRequest(baseUrl, "POST", body)
    }

    fun loginWithCredentials(baseUrl: String, loginId: String?, password: String?): ApiCallResult {
        val body = JSONObject().apply {
            put("action", "login_credentials")
            if (!loginId.isNullOrBlank()) put("loginId", loginId)
            if (!password.isNullOrBlank()) put("password", password)
        }
        return executeRequest(baseUrl, "POST", body)
    }

    fun clearCredentials(baseUrl: String): ApiCallResult {
        val body = JSONObject().apply {
            put("action", "clear_credentials")
        }
        return executeRequest(baseUrl, "POST", body)
    }

    fun importSessionToken(baseUrl: String, token: String): ApiCallResult {
        val body = JSONObject().apply {
            put("action", "import_session")
            put("sessionToken", token)
        }
        return executeRequest(baseUrl, "POST", body)
    }

    private fun executeRequest(baseUrl: String, method: String, payload: JSONObject?): ApiCallResult {
        val cleanBase = baseUrl.trim().trimEnd('/')
        var conn: HttpURLConnection? = null
        return try {
            val url = URL("$cleanBase/api/refill-monitor")
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = 10_000
                readTimeout = 15_000
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Cache-Control", "no-store")
                if (payload != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    outputStream.use { out ->
                        out.write(payload.toString().toByteArray(Charsets.UTF_8))
                    }
                }
            }

            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            val json = if (text.isNotBlank()) {
                try {
                    JSONObject(text)
                } catch (_: Throwable) {
                    null
                }
            } else {
                null
            }

            val dispatchObj = json?.optJSONObject("dispatchResult")
            val dispatchTriggered = dispatchObj?.let { it.optBoolean("triggered", false) }
            val dispatchMessage = dispatchObj?.optString("message", "")?.ifBlank { null }
            val snapshot = json?.takeIf { it.has("config") }?.let { parseSnapshot(it) }

            if (code !in 200..299) {
                val errMsg = json?.optString("error", "")?.ifBlank { null }
                    ?: dispatchMessage
                    ?: "HTTP $code from server"
                ApiCallResult(
                    ok = false,
                    snapshot = snapshot,
                    dispatchTriggered = dispatchTriggered,
                    dispatchMessage = dispatchMessage,
                    error = errMsg
                )
            } else if (snapshot == null) {
                ApiCallResult(ok = false, error = "Unexpected response from server")
            } else {
                ApiCallResult(
                    ok = true,
                    snapshot = snapshot,
                    dispatchTriggered = dispatchTriggered,
                    dispatchMessage = dispatchMessage
                )
            }
        } catch (t: Throwable) {
            ApiCallResult(ok = false, error = t.message ?: "Network error")
        } finally {
            conn?.disconnect()
        }
    }

    private fun parseSnapshot(json: JSONObject): MonitorSnapshotData {
        val cfgObj = json.optJSONObject("config")
        val idsList = mutableListOf<String>()
        val idsArr = cfgObj?.optJSONArray("ids")
        if (idsArr != null) {
            for (i in 0 until idsArr.length()) {
                val id = idsArr.optString(i, "").trim()
                if (id.isNotBlank()) idsList.add(id)
            }
        }
        val config = MonitorConfigData(
            ids = idsList,
            amount = cfgObj?.optInt("amount", 1000) ?: 1000,
            intervalSeconds = cfgObj?.optInt("intervalSeconds", 20) ?: 20
        )

        val logsList = mutableListOf<CheckLogItem>()
        val logsArr = json.optJSONArray("logs")
        if (logsArr != null) {
            for (i in 0 until logsArr.length()) {
                val obj = logsArr.optJSONObject(i) ?: continue
                logsList.add(
                    CheckLogItem(
                        id = obj.optString("id", "$i"),
                        cycle = obj.optInt("cycle", 0),
                        playerId = obj.optString("playerId", "—"),
                        amount = obj.optInt("amount", 0),
                        outcome = obj.optString("outcome", "OTHER"),
                        message = obj.optString("message", ""),
                        source = obj.optString("source", ""),
                        timestamp = obj.optString("timestamp", "")
                    )
                )
            }
        }

        fun optNullableString(key: String): String? =
            if (json.isNull(key)) null else json.optString(key, "").ifBlank { null }

        val latestAlertObj = json.optJSONObject("latestAlert")
        val latestAlert = latestAlertObj?.let { obj ->
            val alertId = obj.optString("alertId", "").trim()
            if (alertId.isBlank()) {
                null
            } else {
                LatestAlertData(
                    alertId = alertId,
                    playerId = obj.optString("playerId", "").trim(),
                    amount = obj.optInt("amount", config.amount),
                    message = obj.optString("message", "").trim(),
                    timestamp = obj.optString("timestamp", "").trim()
                )
            }
        }

        return MonitorSnapshotData(
            dbConfigured = json.optBoolean("dbConfigured", true),
            cloudEnabled = json.optBoolean("cloudEnabled", true),
            hasCloudSession = json.optBoolean("hasCloudSession", false),
            hasCloudCredentials = json.optBoolean("hasCloudCredentials", false),
            loginHint = optNullableString("loginHint"),
            lastLoginAt = optNullableString("lastLoginAt"),
            nextReloginAt = optNullableString("nextReloginAt"),
            autoReloginIntervalMinutes = json.optInt("autoReloginIntervalMinutes", 40),
            lastSource = optNullableString("lastSource"),
            currentPlayerId = optNullableString("currentPlayerId"),
            cycleCount = json.optInt("cycleCount", 0),
            alertCount = json.optInt("alertCount", 0),
            lastCycleAt = optNullableString("lastCycleAt"),
            lastError = optNullableString("lastError"),
            latestAlert = latestAlert,
            config = config,
            logs = logsList
        )
    }

    /** Parses an ISO-8601 UTC timestamp to epoch millis, falling back to current time. */
    fun parseIsoMillis(iso: String?): Long {
        if (iso.isNullOrBlank()) return System.currentTimeMillis()
        val patterns = listOf(
            "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
            "yyyy-MM-dd'T'HH:mm:ss'Z'",
            "yyyy-MM-dd'T'HH:mm:ss.SSSX",
            "yyyy-MM-dd'T'HH:mm:ssX"
        )
        for (p in patterns) {
            try {
                val sdf = SimpleDateFormat(p, Locale.US)
                if (p.endsWith("'Z'")) sdf.timeZone = TimeZone.getTimeZone("UTC")
                val parsed = sdf.parse(iso)
                if (parsed != null) return parsed.time
            } catch (_: Throwable) {
                // Try next pattern
            }
        }
        return System.currentTimeMillis()
    }

    /** Formats an ISO-8601 UTC timestamp to local hh:mm:ss a (safe on API 24+). */
    fun formatIsoTime(iso: String?): String {
        if (iso.isNullOrBlank()) return "—"
        val patterns = listOf(
            "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
            "yyyy-MM-dd'T'HH:mm:ss'Z'",
            "yyyy-MM-dd'T'HH:mm:ss.SSSX",
            "yyyy-MM-dd'T'HH:mm:ssX"
        )
        var parsed: Date? = null
        for (p in patterns) {
            try {
                val sdf = SimpleDateFormat(p, Locale.US)
                if (p.endsWith("'Z'")) sdf.timeZone = TimeZone.getTimeZone("UTC")
                parsed = sdf.parse(iso)
                if (parsed != null) break
            } catch (_: Throwable) {
                // Try next pattern
            }
        }
        if (parsed == null) return iso.take(19)
        return SimpleDateFormat("hh:mm:ss a", Locale.getDefault()).format(parsed)
    }
}
