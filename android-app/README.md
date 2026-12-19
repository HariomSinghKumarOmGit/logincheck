# LoginAuto Alarm — Android APK (`com.loginauto.alarm`)

Native Kotlin Android app that receives **high-priority Firebase Cloud Messaging (FCM)** pushes from your existing GitHub Actions / Vercel monitor and rings like a **real lock-screen alarm** (looping `STREAM_ALARM` audio, bypasses silent/vibrate mode, full-screen alert, vibration, **Stop / Snooze 5 min**).

> Your existing Next.js app, `package.json`, and Vercel deployment **completely ignore this folder**.

---

## Step 1: Firebase setup (one-time, free)

1. Go to [Firebase Console](https://console.firebase.google.com/) → **Add project** (turn off Analytics).
2. Click the **Android icon** to register your app:
   - **Package name:** `com.loginauto.alarm`
   - Download **`google-services.json`**
3. Click **Project settings (gear icon)** → **Service accounts** → **Generate new private key**.
   - Keep this downloaded `.json` private — **never commit it to Git**.

---

## Step 2: Add 2 GitHub Secrets

In your GitHub repo → **Settings → Secrets and variables → Actions → New repository secret**:

| Secret name | Value |
|---|---|
| `FIREBASE_GOOGLE_SERVICES_JSON` | Full contents of **`google-services.json`** |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Full contents of your **Firebase service account `.json`** |

*(Optional)* If you also want Vercel server-side notifications to push FCM alerts, add `FIREBASE_SERVICE_ACCOUNT_JSON` to Vercel Environment Variables too.

*(Optional)* By default, the app subscribes to topic **`refill_alerts`**, so you do **not** need to copy/paste a device token. If you want a custom topic, set `FIREBASE_FCM_TOPIC` in both GitHub secrets/vars and inside the app Settings.

---

## Step 3: Build & download the APK (no Android Studio needed!)

1. Push these files to your GitHub `main` branch.
2. Go to **Actions → Build Android Alarm APK → Run workflow**.
3. When it finishes (~3–5 min), download the **`LoginAuto-Alarm-APK`** artifact zip and unzip `app-debug.apk`.
4. Send `app-debug.apk` to your Android phone and install it (allow "Install unknown apps" if prompted).

---

## Step 4: First-time phone setup

Open **LoginAuto Alarm** on your phone:
1. Check that **Push Connection (FCM)** says `Connected • subscribed to 'refill_alerts'`.
2. Tap all **Reliability Permissions** buttons:
   - **Allow Notifications**
   - **Disable Battery Optimization** (set to *Unrestricted* — crucial!)
   - **Allow Full-Screen Alarms** (Android 14+)
   - **Allow Exact Alarms** (for Snooze)
3. Tap **Test Alarm Now** to hear the real lock-screen alarm ring and test **Stop / Snooze**.

---

## Step 5: Test end-to-end from GitHub

Go to **Actions → Build Android Alarm APK → Run workflow** → check **`Send a test FCM alarm push`** → run it. Your phone should wake up and ring like a real alarm within ~2 seconds!

Or test locally from your Mac:
```bash
node scripts/test-fcm-alarm.mjs /path/to/your-firebase-adminsdk.json
```
