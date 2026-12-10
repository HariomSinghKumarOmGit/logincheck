import crypto from 'node:crypto';
import { createAdminClient } from '@/lib/supabase/admin';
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
  const admin = createAdminClient();

  // 1. Acquire distributed lock so overlapping cron/manual runs never collide
  const { data: lockAcquired, error: lockError } = await admin.rpc('acquire_monitoring_lock', {
    p_owner: lockOwner,
    p_ttl_seconds: 110,
  });

  if (lockError || !lockAcquired) {
    return {
      runId,
      acquired: false,
      reason: lockError ? lockError.message : 'Monitoring is paused or another run is active',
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
    const { data: settingsData } = await admin
      .from('monitoring_settings')
      .select('*')
      .eq('id', 1)
      .single();

    const settings = settingsData as MonitoringSettings | null;
    const timeoutMs = settings?.request_timeout_ms ?? 10000;
    const maxRetries = settings?.max_retries ?? 2;
    const concurrencyLimit = settings?.concurrency_limit ?? 5;

    // Fetch all enabled accounts whose user also has monitoring_enabled = true
    const { data: accounts, error: accountsError } = await admin
      .from('monitored_accounts')
      .select('*, profiles!inner(id, monitoring_enabled)')
      .eq('monitoring_enabled', true)
      .eq('profiles.monitoring_enabled', true);

    if (accountsError) {
      throw new Error(`Failed to fetch monitored accounts: ${accountsError.message}`);
    }

    const accountList = (accounts ?? []) as MonitoredAccountWithCredentials[];
    total = accountList.length;

    await runWithConcurrency(accountList, concurrencyLimit, async (account) => {
      const previousStatus: AccountStatus = account.status;
      const result = await verifyWithRetry(account, timeoutMs, maxRetries);
      const nowIso = new Date().toISOString();
      const statusChanged = previousStatus !== result.status;

      if (result.status === 'ACTIVE') active += 1;
      else if (result.status === 'BLOCKED') blocked += 1;
      else unknown += 1;

      const updatePayload: Record<string, unknown> = {
        status: result.status,
        last_checked_at: nowIso,
        consecutive_failures: result.status === 'UNKNOWN' ? account.consecutive_failures + 1 : 0,
        last_error: result.status === 'UNKNOWN' ? result.message : null,
      };

      if (result.status === 'ACTIVE' || result.status === 'BLOCKED') {
        updatePayload.last_verified_at = nowIso;
      }

      if (statusChanged) {
        updatePayload.last_status_change_at = nowIso;
      }

      await admin.from('monitored_accounts').update(updatePayload).eq('id', account.id);

      await admin.from('monitoring_logs').insert({
        account_id: account.id,
        run_id: runId,
        previous_status: previousStatus,
        status: result.status,
        status_changed: statusChanged,
        response_time_ms: result.responseTimeMs,
        http_status: result.httpStatus,
        message: result.message,
        checked_at: nowIso,
      });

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
    await admin.rpc('release_monitoring_lock', {
      p_owner: lockOwner,
      p_status: finalStatus,
      p_duration_ms: durationMs,
      p_summary: {
        total,
        active,
        blocked,
        unknown,
        notificationsSent,
        trigger: options.trigger,
      },
    });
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
