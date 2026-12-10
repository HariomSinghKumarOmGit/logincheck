# AccountPulse — Cloud-Based Automated Account Status Monitoring System

A production-ready, cloud-hosted account monitoring platform built with **Next.js (App Router + TypeScript)**, **Tailwind CSS**, **Supabase (PostgreSQL, Auth, RLS, Realtime)**, **Vercel Cron Jobs**, and **Web Push API (VAPID + Service Worker)**.

---

## Architecture Overview

1. **Admin Console (`/admin`)**: Manage users, assign account IDs and target verification URLs, store AES-256-GCM encrypted credentials at rest, inspect monitoring health, and trigger manual checks.
2. **Cloud Monitoring Engine (`src/lib/monitoring/engine.ts`)**:
   - Invoked every 1 minute via GitHub Actions (`.github/workflows/account-monitor.yml`), Vercel Cron (`GET /api/cron/monitor` with `CRON_SECRET`), or an external scheduler.
   - Uses PostgreSQL distributed locking (`acquire_monitoring_lock` / `release_monitoring_lock`) to prevent overlapping runs.
   - Checks all enabled accounts with bounded concurrency, strict request timeouts, and exponential backoff retries for transient `UNKNOWN` errors.
   - Records every check in `monitoring_logs` and updates `monitored_accounts`.
   - **Never** performs any automated action on `BLOCKED` accounts—records status and notifies dashboard users.
   - **Deduplicated Notifications**: Only sends an `ACTIVE` alert when transitioning from a non-active state to `ACTIVE`.
3. **User Dashboard (`/dashboard`) & Notification Center (`/notifications`)**:
   - Strictly isolated per user via PostgreSQL Row Level Security (RLS) and column-level `REVOKE SELECT (encrypted_credentials)`.
   - Real-time updates via Supabase Realtime.
   - Multi-device browser Web Push notifications via `public/sw.js`.

---

## 1. Environment Variables

Copy `.env.example` to `.env.local` (and configure the same variables in Vercel):

```bash
cp .env.example .env.local
```

Generate required secrets:

```bash
# 32-byte AES-256-GCM encryption key (64 hex chars)
openssl rand -hex 32

# Cron endpoint bearer secret
openssl rand -hex 24

# Web Push VAPID keys
npx web-push generate-vapid-keys
```

---

## 2. Supabase Setup

1. Create a new Supabase project.
2. Open the **SQL Editor** in Supabase and run the entire contents of:
   - `supabase/migrations/001_initial_schema.sql`
3. This creates:
   - Tables: `profiles`, `monitored_accounts`, `monitoring_logs`, `notifications`, `push_subscriptions`, `monitoring_settings`
   - Indexes, `updated_at` triggers, and `handle_new_user()` auth trigger
   - Atomic lock RPCs (`acquire_monitoring_lock`, `release_monitoring_lock`)
   - Column-level `REVOKE SELECT (encrypted_credentials)` + strict RLS policies
   - Supabase Realtime publication on `notifications`, `monitored_accounts`, and `monitoring_settings`
4. **Create your first Admin user**:
   - In Supabase Dashboard → **Authentication → Users → Add User**, create your admin account.
   - Then run in SQL Editor:
     ```sql
     update public.profiles set role = 'admin' where email = 'your-admin@example.com';
     ```

---

## 3. Local Development

```bash
npm install
npm run dev
```

Visit `http://localhost:3000`.

### Built-in Test Endpoint
To test the monitoring engine without an external API, assign an account with:
- **Target URL**: `https://your-app.vercel.app/api/mock-status` (or `http://localhost:3000/api/mock-status` locally)
- **Account ID**:
  - `acct_demo` → returns `ACTIVE`
  - `acct_blocked_demo` → returns `BLOCKED`
  - `acct_unknown_demo` → returns `503 UNKNOWN`

---

## 4. Vercel Deployment & 1-Minute Cron

1. Push this repository to GitHub.
2. Import the repository in **Vercel** and add all environment variables from `.env.example`.
3. `vercel.json` is configured with a daily fallback cron (`0 0 * * *`) for Vercel Hobby plan compatibility, while `.github/workflows/account-monitor.yml` and `.github/workflows/refill-monitor.yml` run continuous self-chaining **1-minute** loops (14–15 minutes per job, backed by a 15-minute watchdog cron):
   ```json
   {
     "crons": [
       {
         "path": "/api/cron/monitor",
         "schedule": "0 0 * * *"
       }
     ]
   }
   ```
   > **Note**: On Vercel Pro/Enterprise you can also set `*/1 * * * *` directly in `vercel.json`. On Vercel Hobby, GitHub Actions (`.github/workflows/account-monitor.yml` with `CRON_SECRET` and `APP_URL`) triggers `GET /api/cron/monitor` every 1 minute.

---

## 5. Future Extensibility

- **Notification Channels (`src/lib/notifications/channels.ts`)**: Ready-to-implement `TelegramNotificationChannel`, `EmailNotificationChannel`, and `WhatsAppNotificationChannel` classes behind the `NotificationChannel` interface.
- **Verification Strategies (`src/lib/monitoring/verifiers.ts`)**: Add new authorized API/webhook verification strategies to `strategies` without changing the core engine.
