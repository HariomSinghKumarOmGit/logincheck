import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { chromium } from 'playwright-core';
import { sendNotification, setVapidDetails } from 'web-push';
import {
  TARGET_URL,
  attemptCredentialLogin,
  checkSingleId,
  forceCredentialRelogin,
  gotoWithRetry,
  isAuthenticatedShellVisible,
  waitForAuthOrRefillReady,
} from '../src/lib/refill-monitor/checker.mjs';
import { sendFcmAlarmPush } from '../src/lib/notifications/fcm.mjs';

const RELOGIN_INTERVAL_MS = 40 * 60 * 1000;

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function getDbConnectionString() {
  return (
    process.env.POSTGRES_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    process.env.LOGINCHECK_WIN_POSTGRES_URL ||
    process.env.LOGINCHECK_WIN_POSTGRES_PRISMA_URL ||
    process.env.LOGINCHECK_WIN_POSTGRES_URL_NON_POOLING ||
    ''
  );
}

function getEncryptionKey() {
  const raw = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  const b64 = Buffer.from(raw, 'base64');
  return b64.length === 32 ? b64 : null;
}

function encryptText(plaintext) {
  const key = getEncryptionKey();
  if (!key) return null;
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptText(payload) {
  const key = getEncryptionKey();
  if (!key || !payload) return null;
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted storageState format.');
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function parseIds(raw) {
  if (!raw) return [];
  return Array.from(
    new Set(
      String(raw)
        .split(/[\n,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

function parseStorageState(raw) {
  if (!raw || !raw.trim()) return null;
  let text = raw.trim();
  if (!text.startsWith('{')) {
    text = Buffer.from(text, 'base64').toString('utf8').trim();
  }
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed.cookies) && !Array.isArray(parsed.origins)) {
    throw new Error('Invalid storageState JSON: missing cookies or origins.');
  }
  return parsed;
}

async function ensureRefillTables(pool) {
  await pool.query(`
    create extension if not exists pgcrypto;

    create table if not exists public.refill_monitor_state (
      id integer primary key default 1 check (id = 1),
      ids jsonb not null default '["22187128", "2338464"]'::jsonb,
      amount integer not null default 1000,
      interval_seconds integer not null default 20,
      cloud_enabled boolean not null default true,
      cycle_count integer not null default 0,
      alert_count integer not null default 0,
      last_cycle_at timestamptz,
      next_cycle_at timestamptz,
      last_source text,
      last_error text,
      latest_alert jsonb,
      encrypted_storage_state text,
      session_updated_at timestamptz,
      encrypted_login_credentials text,
      login_hint text,
      credentials_updated_at timestamptz,
      updated_at timestamptz not null default now()
    );

    alter table public.refill_monitor_state add column if not exists encrypted_login_credentials text;
    alter table public.refill_monitor_state add column if not exists login_hint text;
    alter table public.refill_monitor_state add column if not exists credentials_updated_at timestamptz;
    alter table public.refill_monitor_state add column if not exists last_login_at timestamptz;

    insert into public.refill_monitor_state (id)
    values (1)
    on conflict (id) do nothing;

    create table if not exists public.refill_monitor_logs (
      id uuid primary key default gen_random_uuid(),
      cycle integer not null,
      player_id text not null,
      amount integer not null,
      outcome text not null,
      message text not null,
      source text not null default 'github-actions',
      created_at timestamptz not null default now()
    );
  `);
}

function normalizeVapidSubject(raw) {
  const trimmed = (raw || '').trim();
  if (!trimmed) return 'mailto:admin@example.com';
  if (
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  ) {
    return trimmed;
  }
  return trimmed.includes('@') ? `mailto:${trimmed}` : 'mailto:admin@example.com';
}

function formatAlertTitle(alert) {
  const lower = String(alert.message || '').toLowerCase();
  if (
    lower.includes('insufficient') ||
    lower.includes('not enough') ||
    lower.includes('low balance') ||
    lower.includes('less cash') ||
    lower.includes('available balance')
  ) {
    return `Low Profile Cash (Ready) — ID ${alert.playerId}`;
  }
  return `Cash Limit Exceeded — ID ${alert.playerId}`;
}

async function sendAlerts(pool, alert) {
  const title = formatAlertTitle(alert);
  const body = `Amount: ${alert.amount} NPR — "${alert.message}"`;

  const tasks = [];

  // 1. Native Android Alarm via Firebase Cloud Messaging (dispatched first / in parallel)
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    tasks.push(
      (async () => {
        try {
          const fcmRes = await sendFcmAlarmPush({
            title,
            body,
            alertId: String(alert.alertId || Date.now()),
            playerId: String(alert.playerId || ''),
            amount: String(alert.amount ?? ''),
            message: String(alert.message || ''),
            url: '/refill-monitor',
            timestamp: Date.now(),
          });
          if (fcmRes.skipped) {
            console.warn(`[CI] FCM Alarm skipped: ${fcmRes.reason}`);
          } else {
            console.log(
              `[CI] FCM Alarm dispatched: sent=${fcmRes.sent} failed=${fcmRes.failed} topic=${fcmRes.topic ?? 'none'} tokens=${fcmRes.tokenCount ?? 0}`
            );
            if (fcmRes.errors?.length) {
              console.error('[CI] FCM Alarm errors:', fcmRes.errors.join(' | '));
            }
          }
        } catch (err) {
          console.error('[CI] FCM Alarm dispatch failed:', err);
        }
      })()
    );
  } else {
    console.warn('[CI] FCM Alarm skipped: FIREBASE_SERVICE_ACCOUNT_JSON not set.');
  }

  // 2. Web Push (if VAPID keys + DB configured)
  const vapidPublic = (
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ||
    process.env.VAPID_PUBLIC_KEY ||
    ''
  ).trim();
  const vapidPrivate = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const vapidSubject = normalizeVapidSubject(process.env.VAPID_SUBJECT);

  if (!pool) {
    console.warn('[CI] Web Push skipped: database pool not configured.');
  } else if (!vapidPublic || !vapidPrivate) {
    console.warn('[CI] Web Push skipped: NEXT_PUBLIC_VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set.');
  } else {
    tasks.push(
      (async () => {
        try {
          setVapidDetails(vapidSubject, vapidPublic, vapidPrivate);
          const { rows: subs } = await pool.query(
            `select id, endpoint, p256dh, auth from public.push_subscriptions where enabled = true`
          );
          if (subs.length === 0) {
            console.warn('[CI] Web Push skipped: 0 enabled subscriptions in push_subscriptions.');
          } else {
            const payload = JSON.stringify({
              title,
              body,
              tag: `refill-alert-${alert.alertId}`,
              url: '/refill-monitor',
              type: 'ACTIVE',
              timestamp: Date.now(),
            });
            let sent = 0;
            let failed = 0;
            const expiredIds = [];
            await Promise.allSettled(
              subs.map(async (sub) => {
                try {
                  await sendNotification(
                    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
                    payload,
                    { TTL: 3600, urgency: 'high' }
                  );
                  sent += 1;
                } catch (err) {
                  const code = err && typeof err === 'object' ? err.statusCode : undefined;
                  if (code === 404 || code === 410) {
                    expiredIds.push(sub.id);
                  } else {
                    failed += 1;
                    const msg = err instanceof Error ? err.message : String(err);
                    console.error(`[CI] Web Push send error (status=${code ?? 'unknown'}): ${msg}`);
                  }
                }
              })
            );
            if (expiredIds.length > 0) {
              await pool.query(`delete from public.push_subscriptions where id = any($1::uuid[])`, [
                expiredIds,
              ]);
            }
            console.log(
              `[CI] Web Push dispatched: sent=${sent} failed=${failed} pruned=${expiredIds.length}`
            );
          }
        } catch (err) {
          console.error('[CI] Web Push dispatch failed:', err);
        }
      })()
    );
  }

  // 3. Telegram (optional)
  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChatId = process.env.TELEGRAM_DEFAULT_CHAT_ID;
  if (tgToken && tgChatId) {
    tasks.push(
      fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: tgChatId,
          text: `*${title}*\n${body}`,
          parse_mode: 'Markdown',
        }),
      }).catch(() => {})
    );
  }

  await Promise.allSettled(tasks);
}

function appendStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
  } catch {
    // Ignore summary write errors
  }
}

function readLocalFileConfig() {
  const localStatePath = path.join(process.cwd(), '.refill-monitor-state.json');
  if (!fs.existsSync(localStatePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  } catch {
    return {};
  }
}

async function safeQuery(pool, text, params = [], retries = 1) {
  if (!pool) return null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await pool.query(text, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < retries) {
        console.warn(`[RefillMonitor CI] DB query warning (retrying): ${msg}`);
        await new Promise((resolve) => setTimeout(resolve, 800));
        continue;
      }
      console.warn(`[RefillMonitor CI] DB query failed: ${msg}`);
      return null;
    }
  }
  return null;
}

async function persistStorageState(pool, context, options = {}) {
  if (!pool || !getEncryptionKey() || !context) return;
  try {
    const freshState = await context.storageState();
    const encrypted = encryptText(JSON.stringify(freshState));
    if (encrypted) {
      if (options.markFreshLogin) {
        await safeQuery(
          pool,
          `update public.refill_monitor_state
           set encrypted_storage_state = $1,
               session_updated_at = now(),
               last_login_at = now()
           where id = 1`,
          [encrypted]
        );
      } else {
        await safeQuery(
          pool,
          `update public.refill_monitor_state
           set encrypted_storage_state = $1,
               session_updated_at = now()
           where id = 1`,
          [encrypted]
        );
      }
    }
  } catch (err) {
    console.warn('[RefillMonitor CI] Failed to refresh storageState:', err);
  }
}

async function triggerNextWorkflowRun(loopDurationSeconds) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return false;

  const workflowFile = process.env.WORKFLOW_FILE || 'refill-monitor.yml';
  const ref = process.env.GITHUB_REF_NAME || 'main';
  const currentRunId = Number(process.env.GITHUB_RUN_ID || '0');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };

  try {
    const runsRes = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/runs?per_page=15`,
      { headers }
    ).catch(() => null);
    if (runsRes?.ok) {
      const runsData = await runsRes.json();
      const pendingDispatch = Array.isArray(runsData.workflow_runs)
        ? runsData.workflow_runs.some(
            (run) =>
              run &&
              Number(run.id) !== currentRunId &&
              ['workflow_dispatch', 'push'].includes(String(run.event)) &&
              ['queued', 'waiting', 'pending', 'requested'].includes(String(run.status))
          )
        : false;
      if (pendingDispatch) {
        console.log('[RefillMonitor CI] Next workflow_dispatch run is already queued; skipping self-dispatch.');
        return true;
      }
    }

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const dispatchRes = await fetch(
          `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              ref,
              inputs: { loop_duration_seconds: String(loopDurationSeconds) },
            }),
          }
        );
        if (dispatchRes.ok) {
          console.log(`[RefillMonitor CI] Dispatched next continuous run (${ref}, ${loopDurationSeconds}s).`);
          return true;
        }
        const errText = await dispatchRes.text().catch(() => '');
        console.warn(
          `[RefillMonitor CI] Self-dispatch attempt ${attempt}/3 returned HTTP ${dispatchRes.status}: ${errText}`
        );
      } catch (err) {
        console.warn(`[RefillMonitor CI] Self-dispatch attempt ${attempt}/3 failed:`, err);
      }
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  } catch (err) {
    console.warn('[RefillMonitor CI] Failed to self-dispatch next run:', err);
  }
  return false;
}

function resolveMonitorConfig(dbRow, localFileConfig) {
  const inputIds = parseIds(process.env.INPUT_IDS);
  const envIds = parseIds(process.env.REFILL_MONITOR_IDS);
  const dbIds = Array.isArray(dbRow?.ids) ? dbRow.ids.map(String).filter(Boolean) : [];
  const fileIds = Array.isArray(localFileConfig.ids) ? localFileConfig.ids.map(String).filter(Boolean) : [];
  const ids =
    inputIds.length > 0
      ? inputIds
      : dbIds.length > 0
        ? dbIds
        : envIds.length > 0
          ? envIds
          : fileIds.length > 0
            ? fileIds
            : ['22187128', '2338464'];

  const inputAmount = Number(process.env.INPUT_AMOUNT);
  const envAmount = Number(process.env.REFILL_MONITOR_AMOUNT);
  const amount =
    Number.isFinite(inputAmount) && inputAmount >= 150
      ? Math.round(inputAmount)
      : typeof dbRow?.amount === 'number' && dbRow.amount > 0
        ? dbRow.amount
        : Number.isFinite(envAmount) && envAmount >= 150
          ? Math.round(envAmount)
          : typeof localFileConfig.amount === 'number' && localFileConfig.amount > 0
            ? localFileConfig.amount
            : 1000;

  const inputInterval = Number(process.env.INPUT_INTERVAL_SECONDS);
  const envInterval = Number(process.env.LOOP_INTERVAL_SECONDS);
  const intervalSeconds =
    Number.isFinite(inputInterval) && inputInterval >= 5
      ? Math.round(inputInterval)
      : typeof dbRow?.interval_seconds === 'number' && dbRow.interval_seconds >= 5
        ? Math.round(dbRow.interval_seconds)
        : Number.isFinite(envInterval) && envInterval >= 5
          ? Math.round(envInterval)
          : typeof localFileConfig.intervalSeconds === 'number' && localFileConfig.intervalSeconds >= 5
            ? Math.round(localFileConfig.intervalSeconds)
            : 20;

  return { ids, amount, intervalSeconds };
}

function resolveStoredCredentials(dbRow) {
  if (dbRow?.encrypted_login_credentials) {
    try {
      const decrypted = decryptText(dbRow.encrypted_login_credentials);
      if (decrypted) {
        const parsed = JSON.parse(decrypted);
        if (typeof parsed?.loginId === 'string' && typeof parsed?.password === 'string') {
          const loginId = parsed.loginId.trim();
          if (loginId && parsed.password) {
            return { loginEmail: loginId, loginPassword: parsed.password };
          }
        }
      }
    } catch (err) {
      console.warn(
        '[RefillMonitor CI] Failed to decrypt stored 1win credentials:',
        err instanceof Error ? err.message : err
      );
    }
  }
  return {
    loginEmail: (process.env.ONEWIN_LOGIN_EMAIL || '').trim(),
    loginPassword: process.env.ONEWIN_LOGIN_PASSWORD || '',
  };
}

function isPausedInDb(dbRow, forceRun, loopStartedAtMs) {
  if (!dbRow || dbRow.cloud_enabled !== false) return false;
  if (!forceRun) return true;
  const updatedAtMs = dbRow.updated_at ? new Date(dbRow.updated_at).getTime() : 0;
  return updatedAtMs > loopStartedAtMs;
}

function isBrowserFatalError(err) {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /Target page, context or browser has been closed|Target closed|Target crashed|Session closed|Browser has been closed|Execution context was destroyed|Page crashed|Protocol error/i.test(
    msg
  );
}

function resolveStorageStateFromRow(dbRow) {
  if (process.env.ONEWIN_STORAGE_STATE) {
    try {
      return parseStorageState(process.env.ONEWIN_STORAGE_STATE);
    } catch (err) {
      console.warn('[RefillMonitor CI] Failed to parse ONEWIN_STORAGE_STATE:', err);
    }
  }
  if (dbRow?.encrypted_storage_state) {
    try {
      const decrypted = decryptText(dbRow.encrypted_storage_state);
      if (decrypted) return parseStorageState(decrypted);
    } catch (err) {
      console.warn('[RefillMonitor CI] Failed to decrypt DB storageState:', err);
    }
  }
  return null;
}

async function launchBrowserSession(storageState) {
  const hasDisplay = Boolean(process.env.DISPLAY);
  const browser = await chromium.launch({
    headless: !hasDisplay,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  let healthy = true;
  browser.on('disconnected', () => {
    healthy = false;
  });

  const context = await browser.newContext({
    ...(storageState ? { storageState } : {}),
    viewport: { width: 1366, height: 850 },
  });
  const page = await context.newPage();

  page.on('close', () => {
    healthy = false;
  });
  page.on('crash', () => {
    healthy = false;
  });

  return {
    browser,
    context,
    page,
    isHealthy() {
      return healthy && browser.isConnected() && !page.isClosed();
    },
    async close() {
      healthy = false;
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}

async function main() {
  const dbUrl = getDbConnectionString();
  let pool = null;

  if (dbUrl) {
    const isLocal = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
    let connectionString = dbUrl;
    if (!isLocal) {
      try {
        const parsed = new URL(dbUrl);
        parsed.searchParams.delete('sslmode');
        connectionString = parsed.toString();
      } catch {
        connectionString = dbUrl;
      }
    }
    pool = new Pool({
      connectionString,
      max: 4,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 20000,
      query_timeout: 15000,
      keepAlive: true,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
    });
    pool.on('error', (err) => {
      console.error('[RefillMonitor CI] Idle Postgres pool error (recovered):', err?.message || err);
    });
    await ensureRefillTables(pool);
  }

  let stopRequested = false;
  const handleSignal = (sig) => {
    console.log(`[RefillMonitor CI] Received ${sig}; finishing current step and shutting down cleanly.`);
    stopRequested = true;
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  try {
    let dbRow = null;
    if (pool) {
      const res = await safeQuery(pool, `select * from public.refill_monitor_state where id = 1 limit 1`);
      dbRow = res?.rows?.[0] ?? null;
    }

    const loopStartedAtMs = Date.now();
    const forceRun = process.env.FORCE_RUN === 'true';
    if (dbRow && dbRow.cloud_enabled === false && !forceRun) {
      console.log('[RefillMonitor CI] Cloud cron is paused in dashboard. Skipping run.');
      appendStepSummary('### 1win Refill Monitor\n- Status: **Paused** in dashboard (`cloud_enabled = false`). Skipped.');
      return;
    }

    const localFileConfig = readLocalFileConfig();
    let { ids, amount, intervalSeconds } = resolveMonitorConfig(dbRow, localFileConfig);
    const loopDurationSeconds = Math.max(0, Number(process.env.LOOP_DURATION_SECONDS) || 0);

    let session = null;
    let shouldSelfChain = false;

    const hasTimeRemaining = () =>
      loopDurationSeconds <= 0 ? false : Date.now() - loopStartedAtMs < loopDurationSeconds * 1000;

    try {
      let storageState = resolveStorageStateFromRow(dbRow);
      let { loginEmail, loginPassword } = resolveStoredCredentials(dbRow);
      let cycle = dbRow?.cycle_count ?? 0;
      let alertCount = dbRow?.alert_count ?? 0;
      let latestAlert = dbRow?.latest_alert ?? null;
      let lastError = null;
      let authenticated = false;
      let lastFreshLoginAtMs = dbRow?.last_login_at
        ? new Date(dbRow.last_login_at).getTime()
        : dbRow?.session_updated_at
          ? new Date(dbRow.session_updated_at).getTime()
          : 0;
      let lastStatePersistAtMs = Date.now();
      let consecutiveCycleFailures = 0;

      const refreshDbState = async () => {
        if (!pool) return;
        const res = await safeQuery(pool, `select * from public.refill_monitor_state where id = 1 limit 1`);
        if (res?.rows?.[0]) {
          dbRow = res.rows[0];
          ({ ids, amount, intervalSeconds } = resolveMonitorConfig(dbRow, localFileConfig));
          ({ loginEmail, loginPassword } = resolveStoredCredentials(dbRow));
          cycle = Math.max(cycle, dbRow?.cycle_count ?? 0);
          alertCount = Math.max(alertCount, dbRow?.alert_count ?? 0);
          latestAlert = dbRow?.latest_alert ?? latestAlert;
        }
      };

      const restartSession = async (reason) => {
        console.log(`[RefillMonitor CI] Launching fresh Chromium session (${reason})...`);
        if (session) {
          if (authenticated && session.isHealthy()) {
            try {
              storageState = await session.context.storageState();
            } catch {
              // Ignore storage snapshot error on dying browser
            }
          }
          await session.close();
          session = null;
        }
        await refreshDbState();
        const latestDbStorage = resolveStorageStateFromRow(dbRow);
        if (latestDbStorage) {
          storageState = latestDbStorage;
        }
        session = await launchBrowserSession(storageState);
        authenticated = false;
        await gotoWithRetry(session.page, TARGET_URL).catch(() => {});
        const readyState = await waitForAuthOrRefillReady(session.page, 6000).catch(() => 'unknown');
        authenticated =
          !session.page.url().includes('/login') &&
          (readyState === 'refill' || (await isAuthenticatedShellVisible(session.page)));
        if (authenticated && lastFreshLoginAtMs === 0) {
          lastFreshLoginAtMs = Date.now();
        }
      };

      const ensureAuthenticatedWithRetry = async (reason, forceFreshRelogin = false) => {
        let loginAttempt = 0;
        let forceRelogin = forceFreshRelogin;

        while (!stopRequested) {
          await refreshDbState();
          if (isPausedInDb(dbRow, forceRun, loopStartedAtMs)) {
            return false;
          }

          if (!session || !session.isHealthy()) {
            await restartSession('browser unhealthy during login').catch((err) => {
              console.error('[RefillMonitor CI] Browser launch failed:', err);
            });
          }

          if (session && session.isHealthy() && !forceRelogin) {
            if (!session.page.url().includes('/home/refill')) {
              await gotoWithRetry(session.page, TARGET_URL).catch(() => {});
              await waitForAuthOrRefillReady(session.page, 5000).catch(() => 'unknown');
            }
            const okShell =
              !session.page.url().includes('/login') &&
              (await isAuthenticatedShellVisible(session.page));
            if (okShell) {
              authenticated = true;
              lastError = null;
              if (lastFreshLoginAtMs === 0) lastFreshLoginAtMs = Date.now();
              await safeQuery(
                pool,
                `update public.refill_monitor_state set last_error = null, updated_at = now() where id = 1`
              );
              return true;
            }
          }

          if (!loginEmail || !loginPassword) {
            loginAttempt += 1;
            const msg =
              'No 1win login session or credentials found. Waiting for credentials or session sync in /refill-monitor...';
            lastError = msg;
            if (loginAttempt === 1 || loginAttempt % 5 === 0) {
              cycle += 1;
              console.warn(`[RefillMonitor CI] ${msg}`);
              await safeQuery(
                pool,
                `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
                 values ($1, $2, $3, $4, $5, $6)`,
                [cycle, ids[0] ?? '—', amount, 'AUTH_REQUIRED', msg, 'github-actions']
              );
            }
            await safeQuery(
              pool,
              `update public.refill_monitor_state
               set last_cycle_at = now(),
                   last_source = 'github-actions',
                   last_error = $1,
                   updated_at = now()
               where id = 1`,
              [msg]
            );

            if (loopDurationSeconds <= 0 || !hasTimeRemaining()) {
              return false;
            }
            await new Promise((resolve) => setTimeout(resolve, 30_000));
            forceRelogin = false;
            continue;
          }

          loginAttempt += 1;
          console.log(
            `[RefillMonitor CI] Re-login attempt #${loginAttempt} (${reason}) for ${loginEmail}...`
          );

          let loginRes = { ok: false, reason: 'Browser unavailable' };
          try {
            if (session && session.isHealthy()) {
              loginRes =
                forceRelogin || !session.page.url().includes('/login')
                  ? await forceCredentialRelogin(session.page, loginEmail, loginPassword)
                  : await attemptCredentialLogin(session.page, loginEmail, loginPassword);
            }
          } catch (err) {
            loginRes = {
              ok: false,
              reason: err instanceof Error ? err.message : 'Login attempt crashed',
            };
            if (isBrowserFatalError(err)) {
              await restartSession('login crash').catch(() => {});
            }
          }

          if (loginRes.ok && session && session.isHealthy()) {
            authenticated = true;
            lastError = null;
            lastFreshLoginAtMs = Date.now();
            storageState = await session.context.storageState().catch(() => storageState);
            await persistStorageState(pool, session.context, { markFreshLogin: true });
            await safeQuery(
              pool,
              `update public.refill_monitor_state set last_error = null, updated_at = now() where id = 1`
            );
            console.log(
              `[RefillMonitor CI] Re-login succeeded on attempt #${loginAttempt}; session persisted.`
            );
            return true;
          }

          authenticated = false;
          const failReason =
            loginRes.reason || '1win credential login failed on /login. Retrying automatically...';
          const backoffSec = Math.min(60, 10 + loginAttempt * 5);
          lastError = `${failReason} (retrying in ${backoffSec}s, attempt #${loginAttempt})`;
          console.warn(`[RefillMonitor CI] ${lastError}`);

          if (loginAttempt === 1 || loginAttempt % 5 === 0) {
            cycle += 1;
            await safeQuery(
              pool,
              `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
               values ($1, $2, $3, $4, $5, $6)`,
              [cycle, ids[0] ?? '—', amount, 'AUTH_REQUIRED', lastError, 'github-actions']
            );
          }

          await safeQuery(
            pool,
            `update public.refill_monitor_state
             set last_cycle_at = now(),
                 next_cycle_at = now() + ($2::integer || ' seconds')::interval,
                 last_source = 'github-actions',
                 last_error = $1,
                 updated_at = now()
             where id = 1`,
            [lastError, backoffSec]
          );

          if (loopDurationSeconds <= 0 || !hasTimeRemaining()) {
            return false;
          }

          if (loginAttempt % 3 === 0) {
            await restartSession('periodic browser reset after repeated login failures').catch(() => {});
          }

          forceRelogin = true;
          await new Promise((resolve) => setTimeout(resolve, backoffSec * 1000));
        }

        return false;
      };

      await restartSession('initial startup').catch((err) => {
        console.warn('[RefillMonitor CI] Initial browser launch failed (will retry):', err);
      });
      let skipMainLoop = false;
      if (!authenticated) {
        const loggedIn = await ensureAuthenticatedWithRetry('initial startup session check', false);
        if (!loggedIn) {
          if (loopDurationSeconds <= 0) {
            appendStepSummary(`### 1win Refill Monitor\n- ⚠️ **Auth Required**: ${lastError || 'Login failed'}`);
            return;
          }
          skipMainLoop = true;
        }
      }

      let iteration = 0;

      while (!stopRequested && !skipMainLoop) {
        const cycleStartMs = Date.now();

        if (iteration > 0) {
          await refreshDbState();
        }

        if (isPausedInDb(dbRow, forceRun, loopStartedAtMs)) {
          console.log('[RefillMonitor CI] Cloud cron was paused in dashboard. Stopping loop.');
          break;
        }

        if (ids.length === 0) {
          lastError = 'No player IDs configured. Add player IDs in /refill-monitor.';
          console.warn(`[RefillMonitor CI] ${lastError} Waiting 30s...`);
          await safeQuery(
            pool,
            `update public.refill_monitor_state
             set last_cycle_at = now(),
                 next_cycle_at = now() + interval '30 seconds',
                 last_source = 'github-actions',
                 last_error = $1,
                 updated_at = now()
             where id = 1`,
            [lastError]
          );
          if (loopDurationSeconds <= 0 || !hasTimeRemaining()) break;
          await new Promise((resolve) => setTimeout(resolve, 30_000));
          iteration += 1;
          continue;
        }

        if (!session || !session.isHealthy() || consecutiveCycleFailures >= 3) {
          const reason =
            consecutiveCycleFailures >= 3
              ? `${consecutiveCycleFailures} consecutive cycle failures`
              : 'browser or page closed/crashed';
          consecutiveCycleFailures = 0;
          await restartSession(reason);
        }

        if (!authenticated) {
          const ok = await ensureAuthenticatedWithRetry('session not authenticated', false);
          if (!ok) {
            if (isPausedInDb(dbRow, forceRun, loopStartedAtMs) || loopDurationSeconds <= 0 || !hasTimeRemaining()) {
              break;
            }
            iteration += 1;
            continue;
          }
        }

        // Proactive 40-minute re-login so the 1win session stays fresh
        if (
          loginEmail &&
          loginPassword &&
          lastFreshLoginAtMs > 0 &&
          Date.now() - lastFreshLoginAtMs >= RELOGIN_INTERVAL_MS
        ) {
          console.log('[RefillMonitor CI] 40-minute scheduled re-login triggered; refreshing 1win session...');
          let reloginRes = { ok: false, reason: 'Scheduled re-login error' };
          try {
            reloginRes = await forceCredentialRelogin(session.page, loginEmail, loginPassword);
          } catch (err) {
            reloginRes = { ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
          if (reloginRes.ok && session.isHealthy()) {
            authenticated = true;
            lastError = null;
            lastFreshLoginAtMs = Date.now();
            storageState = await session.context.storageState().catch(() => storageState);
            await persistStorageState(pool, session.context, { markFreshLogin: true });
            console.log('[RefillMonitor CI] 40-minute scheduled re-login succeeded.');
          } else {
            console.warn(
              `[RefillMonitor CI] 40-minute scheduled re-login failed: ${reloginRes.reason || 'unknown error'}`
            );
            authenticated = false;
            const ok = await ensureAuthenticatedWithRetry('40-minute scheduled re-login failed', true);
            if (!ok) {
              if (isPausedInDb(dbRow, forceRun, loopStartedAtMs) || loopDurationSeconds <= 0 || !hasTimeRemaining()) {
                break;
              }
              iteration += 1;
              continue;
            }
          }
        }

        cycle += 1;
        lastError = null;
        const results = [];
        let cycleHadHealthyResult = false;

        for (let idx = 0; idx < ids.length; idx += 1) {
          if (stopRequested) break;
          const playerId = ids[idx];

          try {
            if (!session || !session.isHealthy()) {
              await restartSession('page closed mid-cycle');
              if (!authenticated) {
                const ok = await ensureAuthenticatedWithRetry('recovered after mid-cycle crash', false);
                if (!ok) break;
              }
            }

            const checkStartedAtMs = Date.now();
            let result = await checkSingleId(session.page, playerId, amount, {
              loginEmail,
              loginPassword,
            });

            if (result.outcome === 'AUTH_REQUIRED') {
              console.log(`[RefillMonitor CI] Auth required on ID=${playerId}; re-logging in until working...`);
              authenticated = false;
              const ok = await ensureAuthenticatedWithRetry(`auth required on ID ${playerId}`, true);
              if (ok && session?.isHealthy()) {
                result = await checkSingleId(session.page, playerId, amount, {
                  loginEmail,
                  loginPassword,
                  _reauthenticated: true,
                });
              } else {
                break;
              }
            }

            const checkElapsedSec = ((Date.now() - checkStartedAtMs) / 1000).toFixed(1);
            results.push({ playerId, ...result });
            console.log(
              `[RefillMonitor CI] Cycle=${cycle} ID=${playerId} outcome=${result.outcome} check=${checkElapsedSec}s msg=${result.message}`
            );

            if (result.outcome === 'ALERT' || result.outcome === 'IGNORED') {
              cycleHadHealthyResult = true;
            } else if (result.outcome === 'OTHER' && !/No notification message detected/i.test(result.message)) {
              cycleHadHealthyResult = true;
            }

            await safeQuery(
              pool,
              `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
               values ($1, $2, $3, $4, $5, $6)`,
              [cycle, playerId, amount, result.outcome, result.message, 'github-actions']
            );

            if (result.outcome === 'ALERT') {
              alertCount += 1;
              latestAlert = {
                alertId: `${Date.now()}-${playerId}`,
                playerId,
                amount,
                message: result.message,
                timestamp: new Date().toISOString(),
              };
              await Promise.allSettled([
                safeQuery(
                  pool,
                  `update public.refill_monitor_state
                   set alert_count = $1,
                       latest_alert = $2::jsonb,
                       updated_at = now()
                   where id = 1`,
                  [alertCount, JSON.stringify(latestAlert)]
                ),
                sendAlerts(pool, latestAlert),
              ]);
            }

            if (result.outcome === 'AUTH_REQUIRED') {
              authenticated = false;
              lastError = result.message;
              await ensureAuthenticatedWithRetry(`persistent auth required on ID ${playerId}`, true);
              break;
            }

            if (result.reauthenticated && session?.isHealthy()) {
              authenticated = true;
              lastFreshLoginAtMs = Date.now();
              storageState = await session.context.storageState().catch(() => storageState);
              await persistStorageState(pool, session.context, { markFreshLogin: true });
            }
          } catch (err) {
            const fatalBrowserErr = isBrowserFatalError(err);
            let onLogin = false;
            try {
              onLogin = Boolean(session?.page && !session.page.isClosed() && session.page.url().includes('/login'));
            } catch {
              onLogin = false;
            }
            const outcome = onLogin ? 'AUTH_REQUIRED' : 'ERROR';
            const msg = onLogin
              ? 'Redirected to /login during check; recovering with auto re-login.'
              : err instanceof Error
                ? err.message
                : 'Unexpected check error';
            results.push({ playerId, outcome, message: msg });
            console.error(`[RefillMonitor CI] Cycle=${cycle} ID=${playerId} ${outcome}:`, msg);
            await safeQuery(
              pool,
              `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
               values ($1, $2, $3, $4, $5, $6)`,
              [cycle, playerId, amount, outcome, msg, 'github-actions']
            );

            if (fatalBrowserErr) {
              lastError = `Browser crashed (${msg}); restarting session...`;
              await restartSession('checkSingleId fatal browser error').catch(() => {});
              if (!authenticated) {
                await ensureAuthenticatedWithRetry('browser crash recovery', false);
              }
            } else if (onLogin) {
              authenticated = false;
              lastError = msg;
              await ensureAuthenticatedWithRetry('redirected to /login during check', false);
              break;
            } else {
              lastError = msg;
            }
          }

          if (!stopRequested && idx < ids.length - 1 && session?.isHealthy()) {
            await session.page.waitForTimeout(1000).catch(() => {});
          }
        }

        if (cycleHadHealthyResult) {
          consecutiveCycleFailures = 0;
        } else if (results.length > 0) {
          consecutiveCycleFailures += 1;
        }

        const cycleDurationMs = Date.now() - cycleStartMs;
        let waitMs = Math.max(500, intervalSeconds * 1000 - cycleDurationMs);

        await safeQuery(
          pool,
          `update public.refill_monitor_state
           set cycle_count = $1,
               alert_count = $2,
               last_cycle_at = now(),
               next_cycle_at = now() + ($5::integer || ' milliseconds')::interval,
               last_source = 'github-actions',
               last_error = $3,
               latest_alert = $4::jsonb,
               updated_at = now()
           where id = 1`,
          [
            cycle,
            alertCount,
            lastError,
            latestAlert ? JSON.stringify(latestAlert) : null,
            Math.round(waitMs),
          ]
        );

        // Periodically refresh storageState every 10 minutes so DB always has recent session cookies
        if (authenticated && session?.isHealthy() && Date.now() - lastStatePersistAtMs >= 10 * 60 * 1000) {
          lastStatePersistAtMs = Date.now();
          await persistStorageState(pool, session.context);
        }

        const lines = results.map(
          (r) => `- \`${r.playerId}\` (${amount} NPR): **${r.outcome}** — ${r.message}`
        );
        if (lines.length > 0) {
          appendStepSummary(`### 1win Refill Monitor (Cycle #${cycle})\n${lines.join('\n')}`);
        }

        if (
          isPausedInDb(dbRow, forceRun, loopStartedAtMs) ||
          loopDurationSeconds <= 0 ||
          stopRequested
        ) {
          break;
        }

        const elapsedMs = Date.now() - loopStartedAtMs;
        if (elapsedMs + waitMs > loopDurationSeconds * 1000) {
          break;
        }

        console.log(
          `[RefillMonitor CI] Cycle #${cycle} finished in ${(cycleDurationMs / 1000).toFixed(1)}s (target interval: ${intervalSeconds}s); waiting ${(waitMs / 1000).toFixed(1)}s before next cycle...`
        );

        // Sleep in short slices so DB config changes (e.g. shortening interval or pausing) take effect quickly
        let sleepRemainingMs = waitMs;
        while (sleepRemainingMs > 0 && !stopRequested) {
          const prevInterval = intervalSeconds;
          const sliceMs = Math.min(sleepRemainingMs, 5_000);
          await new Promise((resolve) => setTimeout(resolve, sliceMs));
          sleepRemainingMs -= sliceMs;
          if (sleepRemainingMs > 0 && pool) {
            await refreshDbState();
            if (isPausedInDb(dbRow, forceRun, loopStartedAtMs)) {
              break;
            }
            if (intervalSeconds !== prevInterval) {
              sleepRemainingMs = Math.max(0, intervalSeconds * 1000 - (Date.now() - cycleStartMs));
            }
          }
        }
        iteration += 1;
      }

      if (authenticated && session?.isHealthy()) {
        await persistStorageState(pool, session.context);
      }

      if (process.env.SELF_CHAIN === 'true' && loopDurationSeconds > 0 && !stopRequested) {
        await refreshDbState();
        shouldSelfChain = !isPausedInDb(dbRow, forceRun, loopStartedAtMs);
      }

      if (session) {
        await session.close();
        session = null;
      }

      if (shouldSelfChain) {
        await triggerNextWorkflowRun(loopDurationSeconds);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Fatal refill monitor run error';
      await safeQuery(
        pool,
        `update public.refill_monitor_state
         set last_source = 'github-actions',
             last_error = $1,
             updated_at = now()
         where id = 1`,
        [msg]
      );
      if (session) {
        await session.close().catch(() => {});
        session = null;
      }
      if (process.env.SELF_CHAIN === 'true' && loopDurationSeconds > 0 && !stopRequested) {
        await refreshDbState().catch(() => {});
        if (!isPausedInDb(dbRow, forceRun, loopStartedAtMs)) {
          console.warn('[RefillMonitor CI] Fatal error occurred; waiting 15s then self-chaining recovery run...');
          await new Promise((resolve) => setTimeout(resolve, 15_000));
          await triggerNextWorkflowRun(loopDurationSeconds);
        }
      }
      throw err;
    } finally {
      if (session) await session.close().catch(() => {});
    }
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[RefillMonitor CI] Fatal error:', err);
  process.exit(1);
});
