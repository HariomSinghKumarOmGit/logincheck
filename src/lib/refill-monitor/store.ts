import { dbQuery, isDatabaseConfigured } from '@/lib/db';
import { encryptText } from '@/lib/crypto';
import { sendWebPushToAllEnabled } from '@/lib/notifications/push';
import { optionalChannels } from '@/lib/notifications/channels';
import type { CheckOutcome } from './types';

export interface StoredRefillConfig {
  ids: string[];
  amount: number;
  intervalSeconds: number;
}

export interface StoredRefillAlert {
  alertId: string;
  playerId: string;
  amount: number;
  message: string;
  timestamp: string;
}

export interface StoredRefillLog {
  id: string;
  cycle: number;
  playerId: string;
  amount: number;
  outcome: CheckOutcome;
  message: string;
  source?: string;
  timestamp: string;
}

export interface CloudRefillSnapshot {
  dbConfigured: boolean;
  cloudEnabled: boolean;
  hasCloudSession: boolean;
  sessionUpdatedAt: string | null;
  lastSource: string | null;
  cycleCount: number;
  alertCount: number;
  lastCycleAt: string | null;
  nextCycleAt: string | null;
  lastError: string | null;
  latestAlert: StoredRefillAlert | null;
  config: StoredRefillConfig;
  logs: StoredRefillLog[];
}

const DEFAULT_CONFIG: StoredRefillConfig = {
  ids: ['22187128', '2338464'],
  amount: 1000,
  intervalSeconds: 60,
};

export async function getCloudRefillState(): Promise<CloudRefillSnapshot | null> {
  if (!isDatabaseConfigured()) return null;

  try {
    const [stateRes, logsRes] = await Promise.all([
      dbQuery<{
        ids: unknown;
        amount: number;
        interval_seconds: number;
        cloud_enabled: boolean;
        cycle_count: number;
        alert_count: number;
        last_cycle_at: string | null;
        next_cycle_at: string | null;
        last_source: string | null;
        last_error: string | null;
        latest_alert: StoredRefillAlert | null;
        encrypted_storage_state: string | null;
        session_updated_at: string | null;
      }>(`select * from public.refill_monitor_state where id = 1 limit 1`),
      dbQuery<{
        id: string;
        cycle: number;
        player_id: string;
        amount: number;
        outcome: CheckOutcome;
        message: string;
        source: string;
        created_at: string;
      }>(
        `select id, cycle, player_id, amount, outcome, message, source, created_at
         from public.refill_monitor_logs
         order by created_at desc
         limit 150`
      ),
    ]);

    const row = stateRes.rows[0];
    const ids = Array.isArray(row?.ids)
      ? row.ids.map(String).filter(Boolean)
      : DEFAULT_CONFIG.ids;

    return {
      dbConfigured: true,
      cloudEnabled: row?.cloud_enabled ?? true,
      hasCloudSession: Boolean(row?.encrypted_storage_state),
      sessionUpdatedAt: row?.session_updated_at ? new Date(row.session_updated_at).toISOString() : null,
      lastSource: row?.last_source ?? null,
      cycleCount: row?.cycle_count ?? 0,
      alertCount: row?.alert_count ?? 0,
      lastCycleAt: row?.last_cycle_at ? new Date(row.last_cycle_at).toISOString() : null,
      nextCycleAt: row?.next_cycle_at ? new Date(row.next_cycle_at).toISOString() : null,
      lastError: row?.last_error ?? null,
      latestAlert: row?.latest_alert ?? null,
      config: {
        ids,
        amount: typeof row?.amount === 'number' && row.amount > 0 ? row.amount : DEFAULT_CONFIG.amount,
        intervalSeconds:
          typeof row?.interval_seconds === 'number' && row.interval_seconds >= 10
            ? row.interval_seconds
            : DEFAULT_CONFIG.intervalSeconds,
      },
      logs: logsRes.rows.map((l) => ({
        id: l.id,
        cycle: l.cycle,
        playerId: l.player_id,
        amount: l.amount,
        outcome: l.outcome,
        message: l.message,
        source: l.source,
        timestamp: new Date(l.created_at).toISOString(),
      })),
    };
  } catch (err) {
    console.error('[RefillMonitorStore] Failed to read cloud state:', err);
    return null;
  }
}

export async function saveCloudRefillConfig(input: {
  ids?: string[];
  amount?: number;
  intervalSeconds?: number;
  cloudEnabled?: boolean;
}): Promise<void> {
  if (!isDatabaseConfigured()) return;

  const updates: string[] = ['updated_at = now()'];
  const values: unknown[] = [];

  if (input.ids !== undefined) {
    values.push(JSON.stringify(input.ids));
    updates.push(`ids = $${values.length}::jsonb`);
  }
  if (input.amount !== undefined) {
    values.push(input.amount);
    updates.push(`amount = $${values.length}`);
  }
  if (input.intervalSeconds !== undefined) {
    values.push(input.intervalSeconds);
    updates.push(`interval_seconds = $${values.length}`);
  }
  if (input.cloudEnabled !== undefined) {
    values.push(input.cloudEnabled);
    updates.push(`cloud_enabled = $${values.length}`);
  }

  if (values.length === 0) return;

  await dbQuery(
    `update public.refill_monitor_state
     set ${updates.join(', ')}
     where id = 1`,
    values
  );
}

export async function saveCloudRefillSession(rawSessionInput: string): Promise<void> {
  if (!isDatabaseConfigured()) {
    throw new Error('Database is not configured (set POSTGRES_URL or DATABASE_URL).');
  }

  let normalizedJson = rawSessionInput.trim();
  if (!normalizedJson.startsWith('{')) {
    // Support base64-encoded storageState JSON
    normalizedJson = Buffer.from(normalizedJson, 'base64').toString('utf8').trim();
  }

  let parsed: { cookies?: unknown; origins?: unknown };
  try {
    parsed = JSON.parse(normalizedJson) as { cookies?: unknown; origins?: unknown };
  } catch {
    throw new Error('Session token must be valid Playwright storageState JSON or base64 JSON.');
  }

  if (!Array.isArray(parsed.cookies) && !Array.isArray(parsed.origins)) {
    throw new Error('Invalid storageState format: missing cookies/origins arrays.');
  }

  const encrypted = encryptText(JSON.stringify(parsed));
  await dbQuery(
    `update public.refill_monitor_state
     set encrypted_storage_state = $1,
         session_updated_at = now(),
         last_error = null,
         updated_at = now()
     where id = 1`,
    [encrypted]
  );
}

export async function clearCloudRefillSession(): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await dbQuery(
    `update public.refill_monitor_state
     set encrypted_storage_state = null,
         session_updated_at = null,
         updated_at = now()
     where id = 1`
  );
}

export async function recordCloudRefillLog(entry: {
  cycle: number;
  playerId: string;
  amount: number;
  outcome: CheckOutcome;
  message: string;
  source: string;
}): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    await dbQuery(
      `insert into public.refill_monitor_logs (cycle, player_id, amount, outcome, message, source)
       values ($1, $2, $3, $4, $5, $6)`,
      [entry.cycle, entry.playerId, entry.amount, entry.outcome, entry.message, entry.source]
    );
  } catch (err) {
    console.error('[RefillMonitorStore] Failed to record log:', err);
  }
}

export async function updateCloudRefillRunMeta(meta: {
  cycleCount?: number;
  alertCount?: number;
  lastCycleAt?: string | null;
  nextCycleAt?: string | null;
  lastSource?: string | null;
  lastError?: string | null;
  latestAlert?: StoredRefillAlert | null;
}): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    const updates: string[] = ['updated_at = now()'];
    const values: unknown[] = [];

    if (meta.cycleCount !== undefined) {
      values.push(meta.cycleCount);
      updates.push(`cycle_count = $${values.length}`);
    }
    if (meta.alertCount !== undefined) {
      values.push(meta.alertCount);
      updates.push(`alert_count = $${values.length}`);
    }
    if (meta.lastCycleAt !== undefined) {
      values.push(meta.lastCycleAt);
      updates.push(`last_cycle_at = $${values.length}`);
    }
    if (meta.nextCycleAt !== undefined) {
      values.push(meta.nextCycleAt);
      updates.push(`next_cycle_at = $${values.length}`);
    }
    if (meta.lastSource !== undefined) {
      values.push(meta.lastSource);
      updates.push(`last_source = $${values.length}`);
    }
    if (meta.lastError !== undefined) {
      values.push(meta.lastError);
      updates.push(`last_error = $${values.length}`);
    }
    if (meta.latestAlert !== undefined) {
      values.push(meta.latestAlert ? JSON.stringify(meta.latestAlert) : null);
      updates.push(`latest_alert = $${values.length}::jsonb`);
    }

    if (values.length === 0) return;

    await dbQuery(
      `update public.refill_monitor_state
       set ${updates.join(', ')}
       where id = 1`,
      values
    );
  } catch (err) {
    console.error('[RefillMonitorStore] Failed to update run meta:', err);
  }
}

export async function dispatchRefillAlertNotifications(alert: StoredRefillAlert): Promise<void> {
  const title = `Cash Limit Exceeded — ID ${alert.playerId}`;
  const body = `Amount: ${alert.amount} NPR — "${alert.message}"`;

  try {
    let userIds: string[] = [];
    if (isDatabaseConfigured()) {
      const { rows } = await dbQuery<{ user_id: string | null }>(
        `select distinct user_id from public.push_subscriptions where enabled = true and user_id is not null`
      );
      userIds = rows.map((r) => r.user_id).filter((id): id is string => Boolean(id));
    }

    await Promise.all([
      sendWebPushToAllEnabled({
        title,
        body,
        tag: `refill-alert-${alert.alertId}`,
        url: '/refill-monitor',
        type: 'ACTIVE',
      }),
      ...optionalChannels
        .filter((ch) => ch.isEnabled())
        .map((ch) =>
          ch.send({
            userIds,
            title,
            message: body,
            type: 'ACTIVE',
            url: '/refill-monitor',
          })
        ),
    ]);
  } catch (err) {
    console.error('[RefillMonitorStore] Failed to dispatch alert notifications:', err);
  }
}
