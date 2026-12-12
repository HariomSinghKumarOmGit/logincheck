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

const RELOGIN_INTERVAL_MS = 40 * 60 * 1000;

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function getDbConnectionString() {
  return (
    process.env.POSTGRES_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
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
      interval_seconds integer not null default 60,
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

  // 1. Web Push (if VAPID keys + DB configured)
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
  }

  // 2. Telegram (optional)
  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChatId = process.env.TELEGRAM_DEFAULT_CHAT_ID;
  if (tgToken && tgChatId) {
    await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: tgChatId,
        text: `*${title}*\n${body}`,
        parse_mode: 'Markdown',
      }),
    }).catch(() => {});
  }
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

async function persistStorageState(pool, context, options = {}) {
  if (!pool || !getEncryptionKey()) return;
  try {
    const freshState = await context.storageState();
    const encrypted = encryptText(JSON.stringify(freshState));
    if (encrypted) {
      if (options.markFreshLogin) {
        await pool.query(
          `update public.refill_monitor_state
           set encrypted_storage_state = $1,
               session_updated_at = now(),
               last_login_at = now()
           where id = 1`,
          [encrypted]
        );
      } else {
        await pool.query(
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
  if (!token || !repo) return;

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
      `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/runs?per_page=10`,
      { headers }
    );
    if (runsRes.ok) {
      const runsData = await runsRes.json();
      const pending = Array.isArray(runsData.workflow_runs)
        ? runsData.workflow_runs.some(
            (run) =>
              run &&
              Number(run.id) !== currentRunId &&
              ['queued', 'waiting', 'pending', 'requested'].includes(String(run.status))
          )
        : false;
      if (pending) {
        console.log('[RefillMonitor CI] Next workflow run is already queued; skipping self-dispatch.');
        return;
      }
    }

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
    } else {
      const errText = await dispatchRes.text().catch(() => '');
      console.warn(`[RefillMonitor CI] Self-dispatch returned HTTP ${dispatchRes.status}: ${errText}`);
    }
  } catch (err) {
    console.warn('[RefillMonitor CI] Failed to self-dispatch next run:', err);
  }
}

function resolveMonitorConfig(dbRow, localFileConfig) {
  const envIds = parseIds(process.env.REFILL_MONITOR_IDS);
  const dbIds = Array.isArray(dbRow?.ids) ? dbRow.ids.map(String).filter(Boolean) : [];
  const fileIds = Array.isArray(localFileConfig.ids) ? localFileConfig.ids.map(String).filter(Boolean) : [];
  const ids = envIds.length > 0 ? envIds : dbIds.length > 0 ? dbIds : fileIds.length > 0 ? fileIds : ['22187128', '2338464'];

  const envAmount = Number(process.env.REFILL_MONITOR_AMOUNT);
  const amount =
    Number.isFinite(envAmount) && envAmount >= 150
      ? Math.round(envAmount)
      : typeof dbRow?.amount === 'number' && dbRow.amount > 0
        ? dbRow.amount
        : typeof localFileConfig.amount === 'number' && localFileConfig.amount > 0
          ? localFileConfig.amount
          : 1000;

  const envInterval = Number(process.env.LOOP_INTERVAL_SECONDS);
  const intervalSeconds =
    Number.isFinite(envInterval) && envInterval >= 10
      ? Math.round(envInterval)
      : typeof dbRow?.interval_seconds === 'number' && dbRow.interval_seconds >= 10
        ? dbRow.interval_seconds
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
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
    });
    await ensureRefillTables(pool);
  }

  try {
    let dbRow = null;
    if (pool) {
      const res = await pool.query(`select * from public.refill_monitor_state where id = 1 limit 1`);
      dbRow = res.rows[0] ?? null;
    }

    const forceRun = process.env.FORCE_RUN === 'true';
    if (dbRow && dbRow.cloud_enabled === false && !forceRun) {
      console.log('[RefillMonitor CI] Cloud cron is paused in dashboard. Skipping run.');
      appendStepSummary('### 1win Refill Monitor\n- Status: **Paused** in dashboard (`cloud_enabled = false`). Skipped.');
      return;
    }

    const localFileConfig = readLocalFileConfig();
    let { ids, amount, intervalSeconds } = resolveMonitorConfig(dbRow, localFileConfig);

    let browser = null;
    let shouldSelfChain = false;

    try {
      // Resolve 1win storageState (env secret first, then encrypted DB session)
      let storageState = null;
      if (process.env.ONEWIN_STORAGE_STATE) {
        storageState = parseStorageState(process.env.ONEWIN_STORAGE_STATE);
      } else if (dbRow?.encrypted_storage_state) {
        const decrypted = decryptText(dbRow.encrypted_storage_state);
        if (decrypted) storageState = parseStorageState(decrypted);
      }

      let { loginEmail, loginPassword } = resolveStoredCredentials(dbRow);
      const loopDurationSeconds = Math.max(0, Number(process.env.LOOP_DURATION_SECONDS) || 0);
      let cycle = dbRow?.cycle_count ?? 0;
      let alertCount = dbRow?.alert_count ?? 0;
      let latestAlert = dbRow?.latest_alert ?? null;
      let lastError = null;

      if (!storageState && (!loginEmail || !loginPassword)) {
        cycle += 1;
        const msg =
          'No 1win login session or credentials found. Save your 1win credentials or sync a session in /refill-monitor.';
        console.warn(`[RefillMonitor CI] ${msg}`);
        if (pool) {
          await pool.query(
            `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
             values ($1, $2, $3, $4, $5, $6)`,
            [cycle, ids[0] ?? '—', amount, 'AUTH_REQUIRED', msg, 'github-actions']
          );
          await pool.query(
            `update public.refill_monitor_state
             set cycle_count = $1,
                 last_cycle_at = now(),
                 last_source = 'github-actions',
                 last_error = $2,
                 updated_at = now()
             where id = 1`,
            [cycle, msg]
          );
        }
        appendStepSummary(`### 1win Refill Monitor\n- ⚠️ **Auth Required**: ${msg}`);
        return;
      }

      const hasDisplay = Boolean(process.env.DISPLAY);
      browser = await chromium.launch({
        headless: !hasDisplay,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-blink-features=AutomationControlled',
        ],
      });

      const context = await browser.newContext({
        ...(storageState ? { storageState } : {}),
        viewport: { width: 1366, height: 850 },
      });
      const page = await context.newPage();
      await gotoWithRetry(page, TARGET_URL);
      const readyState = await waitForAuthOrRefillReady(page, 6000);

      let authenticated =
        !page.url().includes('/login') &&
        (readyState === 'refill' || (await isAuthenticatedShellVisible(page)));
      const wasInitiallyUnauthenticated = !authenticated;
      let lastFreshLoginAtMs = dbRow?.last_login_at
        ? new Date(dbRow.last_login_at).getTime()
        : dbRow?.session_updated_at
          ? new Date(dbRow.session_updated_at).getTime()
          : 0;
      if (authenticated && lastFreshLoginAtMs === 0) {
        lastFreshLoginAtMs = Date.now();
      }

      if (!authenticated && loginEmail && loginPassword) {
        console.log('[RefillMonitor CI] Session missing or expired; logging in with saved 1win credentials...');
        const loginRes = page.url().includes('/login')
          ? await attemptCredentialLogin(page, loginEmail, loginPassword)
          : await forceCredentialRelogin(page, loginEmail, loginPassword);
        if (loginRes.ok) {
          authenticated = true;
          lastFreshLoginAtMs = Date.now();
          await persistStorageState(pool, context, { markFreshLogin: true });
          if (pool) {
            await pool.query(
              `update public.refill_monitor_state set last_error = null, updated_at = now() where id = 1`
            );
          }
          console.log('[RefillMonitor CI] Credential login succeeded; refreshed encrypted session in Postgres.');
        } else {
          const authMsg =
            loginRes.reason ||
            '1win credential login failed on /login. Check your saved credentials or sync a fresh session.';
          cycle += 1;
          console.warn(`[RefillMonitor CI] ${authMsg}`);
          if (pool) {
            await pool.query(
              `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
               values ($1, $2, $3, $4, $5, $6)`,
              [cycle, ids[0] ?? '—', amount, 'AUTH_REQUIRED', authMsg, 'github-actions']
            );
            await pool.query(
              `update public.refill_monitor_state
               set cycle_count = $1,
                   last_cycle_at = now(),
                   last_source = 'github-actions',
                   last_error = $2,
                   updated_at = now()
               where id = 1`,
              [cycle, authMsg]
            );
          }
          appendStepSummary(`### 1win Refill Monitor\n- ⚠️ **Auth Required**: ${authMsg}`);
          return;
        }
      }
      const loopStartedAtMs = Date.now();
      let iteration = 0;

      while (true) {
        const cycleStartMs = Date.now();

        if (iteration > 0 && pool) {
          const res = await pool.query(`select * from public.refill_monitor_state where id = 1 limit 1`);
          dbRow = res.rows[0] ?? dbRow;
          if (dbRow && dbRow.cloud_enabled === false && !forceRun) {
            console.log('[RefillMonitor CI] Cloud cron was paused in dashboard. Stopping loop.');
            break;
          }
          ({ ids, amount, intervalSeconds } = resolveMonitorConfig(dbRow, localFileConfig));
          ({ loginEmail, loginPassword } = resolveStoredCredentials(dbRow));
          cycle = dbRow?.cycle_count ?? cycle;
          alertCount = dbRow?.alert_count ?? alertCount;
          latestAlert = dbRow?.latest_alert ?? latestAlert;
        }

        if (ids.length === 0) {
          console.warn('[RefillMonitor CI] No player IDs configured; stopping loop.');
          break;
        }

        cycle += 1;
        lastError = null;
        const results = [];

        // Proactive 40-minute re-login so the 1win session stays fresh
        if (
          loginEmail &&
          loginPassword &&
          lastFreshLoginAtMs > 0 &&
          Date.now() - lastFreshLoginAtMs >= RELOGIN_INTERVAL_MS
        ) {
          console.log('[RefillMonitor CI] 40-minute scheduled re-login triggered; refreshing 1win session...');
          const reloginRes = await forceCredentialRelogin(page, loginEmail, loginPassword);
          if (reloginRes.ok) {
            authenticated = true;
            lastFreshLoginAtMs = Date.now();
            await persistStorageState(pool, context, { markFreshLogin: true });
            console.log('[RefillMonitor CI] 40-minute scheduled re-login succeeded.');
          } else {
            console.warn(
              `[RefillMonitor CI] 40-minute scheduled re-login failed: ${reloginRes.reason || 'unknown error'}`
            );
            if (page.url().includes('/login')) {
              authenticated = false;
              lastError =
                reloginRes.reason || '40-minute scheduled re-login failed on /login.';
            }
          }
        }

        for (let idx = 0; idx < ids.length; idx += 1) {
          const playerId = ids[idx];
          try {
            let result = await checkSingleId(page, playerId, amount, {
              loginEmail,
              loginPassword,
            });

            if (result.outcome === 'AUTH_REQUIRED' && loginEmail && loginPassword) {
              console.log(`[RefillMonitor CI] Auth required on ID=${playerId}; attempting automatic re-login...`);
              const reloginRes = await forceCredentialRelogin(page, loginEmail, loginPassword);
              if (reloginRes.ok) {
                authenticated = true;
                lastFreshLoginAtMs = Date.now();
                await persistStorageState(pool, context, { markFreshLogin: true });
                result = await checkSingleId(page, playerId, amount, {
                  loginEmail,
                  loginPassword,
                  _reauthenticated: true,
                });
              } else {
                result = {
                  outcome: 'AUTH_REQUIRED',
                  message: reloginRes.reason || result.message,
                  reauthenticated: false,
                };
              }
            }

            results.push({ playerId, ...result });
            console.log(`[RefillMonitor CI] Cycle=${cycle} ID=${playerId} outcome=${result.outcome} msg=${result.message}`);

            if (pool) {
              await pool.query(
                `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
                 values ($1, $2, $3, $4, $5, $6)`,
                [cycle, playerId, amount, result.outcome, result.message, 'github-actions']
              );
            }

            if (result.outcome === 'ALERT') {
              alertCount += 1;
              latestAlert = {
                alertId: `${Date.now()}-${playerId}`,
                playerId,
                amount,
                message: result.message,
                timestamp: new Date().toISOString(),
              };
              await sendAlerts(pool, latestAlert);
            }

            if (result.outcome === 'AUTH_REQUIRED') {
              authenticated = false;
              lastError = result.message;
              break;
            }

            if (result.reauthenticated) {
              authenticated = true;
              lastFreshLoginAtMs = Date.now();
              await persistStorageState(pool, context, { markFreshLogin: true });
            } else if (!authenticated && !page.url().includes('/login')) {
              authenticated = true;
              if (wasInitiallyUnauthenticated) {
                lastFreshLoginAtMs = Date.now();
                await persistStorageState(pool, context, { markFreshLogin: true });
              }
            }
          } catch (err) {
            const onLogin = page.url().includes('/login');
            const outcome = onLogin ? 'AUTH_REQUIRED' : 'ERROR';
            const msg = onLogin
              ? 'Redirected to /login during check. Please sign in or sync a fresh 1win login session.'
              : err instanceof Error
                ? err.message
                : 'Unexpected check error';
            results.push({ playerId, outcome, message: msg });
            console.error(`[RefillMonitor CI] Cycle=${cycle} ID=${playerId} ${outcome}:`, msg);
            if (pool) {
              await pool.query(
                `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
                 values ($1, $2, $3, $4, $5, $6)`,
                [cycle, playerId, amount, outcome, msg, 'github-actions']
              );
            }
            if (onLogin) {
              authenticated = false;
              lastError = msg;
              break;
            }
          }

          if (idx < ids.length - 1) {
            await page.waitForTimeout(1000).catch(() => {});
          }
        }

        if (pool) {
          await pool.query(
            `update public.refill_monitor_state
             set cycle_count = $1,
                 alert_count = $2,
                 last_cycle_at = now(),
                 next_cycle_at = now() + ($5::integer || ' seconds')::interval,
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
              intervalSeconds,
            ]
          );
        }

        const lines = results.map(
          (r) => `- \`${r.playerId}\` (${amount} NPR): **${r.outcome}** — ${r.message}`
        );
        appendStepSummary(`### 1win Refill Monitor (Cycle #${cycle})\n${lines.join('\n')}`);

        if (!authenticated || loopDurationSeconds <= 0) {
          break;
        }

        const cycleDurationMs = Date.now() - cycleStartMs;
        const waitMs = Math.max(5_000, intervalSeconds * 1000 - cycleDurationMs);
        const elapsedMs = Date.now() - loopStartedAtMs;
        if (elapsedMs + waitMs > loopDurationSeconds * 1000) {
          break;
        }

        console.log(`[RefillMonitor CI] Waiting ${Math.round(waitMs / 1000)}s before next cycle...`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        iteration += 1;
      }

      // Refresh encrypted session in Postgres if still authenticated
      if (authenticated) {
        await persistStorageState(pool, context);
      }

      if (process.env.SELF_CHAIN === 'true' && loopDurationSeconds > 0 && authenticated) {
        let enabledNow = true;
        if (pool) {
          const checkRes = await pool
            .query(`select cloud_enabled from public.refill_monitor_state where id = 1 limit 1`)
            .catch(() => ({ rows: [] }));
          if (checkRes.rows[0]?.cloud_enabled === false) {
            enabledNow = false;
          }
        }
        shouldSelfChain = enabledNow;
      }

      await context.close().catch(() => {});

      if (shouldSelfChain) {
        await triggerNextWorkflowRun(loopDurationSeconds);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Fatal refill monitor run error';
      if (pool) {
        await pool
          .query(
            `update public.refill_monitor_state
             set last_source = 'github-actions',
                 last_error = $1,
                 updated_at = now()
             where id = 1`,
            [msg]
          )
          .catch(() => {});
      }
      throw err;
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[RefillMonitor CI] Fatal error:', err);
  process.exit(1);
});
