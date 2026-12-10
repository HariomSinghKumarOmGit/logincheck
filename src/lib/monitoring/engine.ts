import crypto from 'node:crypto';
import { dbQuery } from '@/lib/db';
import { verifyAccountStatus, type VerificationResult } from '@/lib/monitoring/verifiers';
import { dispatchStatusChangeNotifications } from '@/lib/notifications/service';
import type {
  AccountStatus,
  MonitoredAccountWithCredentials,
  MonitoringSettings,
} from '@/types/database';

export interface MonitoringRunSummary {
  runId: string;
  acquired: boolean;
  reason?: string;
  total: number;
  active: number;
  blocked: number;
  unknown: number;
  notificationsSent: number;
  durationMs: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyWithRetry(
  account: MonitoredAccountWithCredentials,
  timeoutMs: number,
  maxRetries: number
): Promise<VerificationResult> {
  let attempt = 0;
  let result = await verifyAccountStatus(account, timeoutMs);

  while (result.status === 'UNKNOWN' && result.retryable && attempt < maxRetries) {
    attempt += 1;
    const backoffMs = 300 * Math.pow(2, attempt - 1);
    await sleep(backoffMs);
    result = await verifyAccountStatus(account, timeoutMs);
  }

  return result;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item) {
        await worker(item);
      }
    }
  });
  await Promise.all(workers);
}

/**
 * Executes a centralized, idempotent, lock-protected monitoring cycle across all enabled accounts.
 */
export async function runMonitoringCycle(options: {
  trigger: 'cron' | 'manual';
}): Promise<MonitoringRunSummary> {
  const startTime = Date.now();
  const runId = crypto.randomUUID();
  const lockOwner = `${options.trigger}:${runId}`;

  // 1. Acquire distributed lock so overlapping cron/manual runs never collide
  let lockAcquired = false;
  try {
    const lockRes = await dbQuery<{ id: number }>(
      `update public.monitoring_settings
       set lock_owner = $1,
           lock_expires_at = now() + ($2 || ' seconds')::interval,
           last_run_status = 'RUNNING'
       where id = 1
         and is_paused = false
         and (lock_owner is null or lock_expires_at is null or lock_expires_at < now())
       returning id`,
      [lockOwner, '110']
    );
    lockAcquired = lockRes.rows.length > 0;
  } catch (lockError) {
    return {
      runId,
      acquired: false,
      reason: lockError instanceof Error ? lockError.message : 'Failed to acquire lock',
      total: 0,
      active: 0,
      blocked: 0,
      unknown: 0,
      notificationsSent: 0,
      durationMs: Date.now() - startTime,
    };
  }

  if (!lockAcquired) {
    return {
      runId,
      acquired: false,
      reason: 'Monitoring is paused or another run is active',
      total: 0,
      active: 0,
      blocked: 0,
      unknown: 0,
      notificationsSent: 0,
      durationMs: Date.now() - startTime,
    };
  }

  let active = 0;
  let blocked = 0;
  let unknown = 0;
  let notificationsSent = 0;
  let total = 0;
  let finalStatus: 'SUCCESS' | 'PARTIAL_FAILURE' | 'FAILED' = 'SUCCESS';

  try {
    const settingsRes = await dbQuery<MonitoringSettings>(
      `select * from public.monitoring_settings where id = 1 limit 1`
    );

    const settings = settingsRes.rows[0] ?? null;
    const timeoutMs = settings?.request_timeout_ms ?? 10000;
    const maxRetries = settings?.max_retries ?? 2;
    const concurrencyLimit = settings?.concurrency_limit ?? 5;

    // Fetch all enabled accounts whose user also has monitoring_enabled = true
    const accountsRes = await dbQuery<MonitoredAccountWithCredentials>(
      `select ma.*
       from public.monitored_accounts ma
       inner join public.profiles p on p.id = ma.user_id
       where ma.monitoring_enabled = true
         and p.monitoring_enabled = true`
    );

    const accountList = accountsRes.rows;
    total = accountList.length;

    await runWithConcurrency(accountList, concurrencyLimit, async (account) => {
      const previousStatus: AccountStatus = account.status;
      const result = await verifyWithRetry(account, timeoutMs, maxRetries);
      const nowIso = new Date().toISOString();
      const statusChanged = previousStatus !== result.status;

      if (result.status === 'ACTIVE') active += 1;
      else if (result.status === 'BLOCKED') blocked += 1;
      else unknown += 1;

      const consecutiveFailures =
        result.status === 'UNKNOWN' ? account.consecutive_failures + 1 : 0;
      const lastError = result.status === 'UNKNOWN' ? result.message : null;
      const lastVerifiedAt =
        result.status === 'ACTIVE' || result.status === 'BLOCKED'
          ? nowIso
          : account.last_verified_at;
      const lastStatusChangeAt = statusChanged ? nowIso : account.last_status_change_at;

      await dbQuery(
        `update public.monitored_accounts
         set status = $1,
             last_checked_at = $2,
             consecutive_failures = $3,
             last_error = $4,
             last_verified_at = $5,
             last_status_change_at = $6
         where id = $7`,
        [
          result.status,
          nowIso,
          consecutiveFailures,
          lastError,
          lastVerifiedAt,
          lastStatusChangeAt,
          account.id,
        ]
      );

      await dbQuery(
        `insert into public.monitoring_logs
           (account_id, run_id, previous_status, status, status_changed, response_time_ms, http_status, message, checked_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          account.id,
          runId,
          previousStatus,
          result.status,
          statusChanged,
          result.responseTimeMs,
          result.httpStatus,
          result.message,
          nowIso,
        ]
      );

      // Notify only on state transition to ACTIVE (from non-active) or BLOCKED (from non-blocked)
      if (statusChanged && (result.status === 'ACTIVE' || result.status === 'BLOCKED')) {
        const sent = await dispatchStatusChangeNotifications({
          account,
          previousStatus,
          newStatus: result.status,
          runId,
        });
        notificationsSent += sent;
      }
    });

    if (unknown > 0 && active + blocked > 0) {
      finalStatus = 'PARTIAL_FAILURE';
    } else if (unknown > 0 && total > 0 && active + blocked === 0) {
      finalStatus = 'PARTIAL_FAILURE';
    }
  } catch (err) {
    finalStatus = 'FAILED';
    console.error('[MonitoringEngine] Run failed:', err);
  } finally {
    const durationMs = Date.now() - startTime;
    const summaryJson = JSON.stringify({
      total,
      active,
      blocked,
      unknown,
      notificationsSent,
      trigger: options.trigger,
    });
    await dbQuery(
      `update public.monitoring_settings
       set lock_owner = null,
           lock_expires_at = null,
           last_run_at = now(),
           next_run_at = now() + (interval_seconds || ' seconds')::interval,
           last_run_status = $2,
           last_run_duration_ms = $3,
           last_run_summary = $4::jsonb
       where id = 1 and (lock_owner = $1 or lock_owner is null)`,
      [lockOwner, finalStatus, durationMs, summaryJson]
    );
  }

  return {
    runId,
    acquired: true,
    total,
    active,
    blocked,
    unknown,
    notificationsSent,
    durationMs: Date.now() - startTime,
  };
}
