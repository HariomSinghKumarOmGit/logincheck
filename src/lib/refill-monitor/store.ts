import { dbQuery, isDatabaseConfigured } from '@/lib/db';
import { decryptText, encryptText } from '@/lib/crypto';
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
  lastLoginAt: string | null;
  hasCloudCredentials: boolean;
  loginHint: string | null;
  credentialsUpdatedAt: string | null;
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

export function maskLoginId(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '***';
  const atIdx = clean.indexOf('@');
  if (atIdx > 0) {
    const local = clean.slice(0, atIdx);
    const domain = clean.slice(atIdx);
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***${domain}`;
  }
  if (clean.length <= 4) {
    return `${clean.slice(0, 1)}***`;
  }
  return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
}

const DEFAULT_CONFIG: StoredRefillConfig = {
  ids: ['22187128', '2338464'],
  amount: 1000,
  intervalSeconds: 20,
};

let lastCloudStateError: string | null = null;

export function getLastCloudStateError(): string | null {
  return lastCloudStateError;
}

export async function getCloudRefillState(): Promise<CloudRefillSnapshot | null> {
  if (!isDatabaseConfigured()) {
    lastCloudStateError = null;
    return null;
  }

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
        has_cloud_session: boolean;
        session_updated_at: string | null;
        last_login_at?: string | null;
        has_cloud_credentials: boolean;
        login_hint: string | null;
        credentials_updated_at: string | null;
      }>(
        `select ids,
                amount,
                interval_seconds,
                cloud_enabled,
                cycle_count,
                alert_count,
                last_cycle_at,
                next_cycle_at,
                last_source,
                last_error,
                latest_alert,
                (encrypted_storage_state is not null) as has_cloud_session,
                session_updated_at,
                last_login_at,
                (encrypted_login_credentials is not null) as has_cloud_credentials,
                login_hint,
                credentials_updated_at
         from public.refill_monitor_state
         where id = 1
         limit 1`
      ),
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
         limit 50`
      ),
    ]);

    const row = stateRes.rows[0];
    const ids = Array.isArray(row?.ids)
      ? row.ids.map(String).filter(Boolean)
      : DEFAULT_CONFIG.ids;

    lastCloudStateError = null;
    return {
      dbConfigured: true,
      cloudEnabled: row?.cloud_enabled ?? true,
      hasCloudSession: Boolean(row?.has_cloud_session),
      sessionUpdatedAt: row?.session_updated_at ? new Date(row.session_updated_at).toISOString() : null,
      lastLoginAt: row?.last_login_at ? new Date(row.last_login_at).toISOString() : null,
      hasCloudCredentials: Boolean(row?.has_cloud_credentials),
      loginHint: row?.login_hint ?? null,
      credentialsUpdatedAt: row?.credentials_updated_at
        ? new Date(row.credentials_updated_at).toISOString()
        : null,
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
          typeof row?.interval_seconds === 'number' && row.interval_seconds >= 5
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
    lastCloudStateError = err instanceof Error ? err.message : String(err);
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

export async function saveCloudRefillSession(
  rawSessionInput: string,
  options?: { markFreshLogin?: boolean }
): Promise<void> {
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
  if (options?.markFreshLogin) {
    await dbQuery(`alter table public.refill_monitor_state add column if not exists last_login_at timestamptz`).catch(
      () => {}
    );
    await dbQuery(
      `update public.refill_monitor_state
       set encrypted_storage_state = $1,
           session_updated_at = now(),
           last_login_at = now(),
           last_error = null,
           updated_at = now()
       where id = 1`,
      [encrypted]
    );
    return;
  }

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

export async function saveCloudRefillCredentials(input: {
  loginId: string;
  password: string;
}): Promise<{ loginHint: string }> {
  if (!isDatabaseConfigured()) {
    throw new Error('Database is not configured (set POSTGRES_URL or DATABASE_URL).');
  }

  const loginId = input.loginId.trim();
  const password = input.password;
  if (!loginId || !password) {
    throw new Error('Both 1win email/login ID and password are required.');
  }

  const encrypted = encryptText(JSON.stringify({ loginId, password }));
  const loginHint = maskLoginId(loginId);

  await dbQuery(
    `update public.refill_monitor_state
     set encrypted_login_credentials = $1,
         login_hint = $2,
         credentials_updated_at = now(),
         last_error = null,
         updated_at = now()
     where id = 1`,
    [encrypted, loginHint]
  );

  return { loginHint };
}

export async function getCloudRefillCredentials(): Promise<{
  loginId: string;
  password: string;
} | null> {
  if (!isDatabaseConfigured()) return null;

  try {
    const res = await dbQuery<{ encrypted_login_credentials: string | null }>(
      `select encrypted_login_credentials from public.refill_monitor_state where id = 1 limit 1`
    );
    const payload = res.rows[0]?.encrypted_login_credentials;
    if (!payload) return null;

    const decrypted = decryptText(payload);
    const parsed = JSON.parse(decrypted) as { loginId?: unknown; password?: unknown };
    if (typeof parsed.loginId !== 'string' || typeof parsed.password !== 'string') {
      return null;
    }
    if (!parsed.loginId.trim() || !parsed.password) return null;

    return { loginId: parsed.loginId.trim(), password: parsed.password };
  } catch (err) {
    console.error('[RefillMonitorStore] Failed to decrypt stored 1win credentials:', err);
    return null;
  }
}

export async function clearCloudRefillCredentials(): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await dbQuery(
    `update public.refill_monitor_state
     set encrypted_login_credentials = null,
         login_hint = null,
         credentials_updated_at = null,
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
    // Periodically prune old logs to keep only the latest 500 rows (saves storage & egress)
    if (entry.cycle % 25 === 0) {
      await dbQuery(
        `delete from public.refill_monitor_logs
         where id in (
           select id from public.refill_monitor_logs
           order by created_at desc
           offset 500
         )`
      );
    }
  } catch (err) {
    console.error('[RefillMonitorStore] Failed to record log:', err);
  }
}

export async function clearCloudRefillLogs(): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await Promise.all([
    dbQuery(`delete from public.refill_monitor_logs`),
    dbQuery(
      `update public.refill_monitor_state
       set cycle_count = 0,
           alert_count = 0,
           latest_alert = null,
           last_error = null,
           last_cycle_at = null,
           next_cycle_at = null,
           updated_at = now()
       where id = 1`
    ),
  ]);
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

export function formatRefillAlertTitle(alert: Pick<StoredRefillAlert, 'playerId' | 'message'>): string {
  const lower = alert.message.toLowerCase();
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

export async function dispatchRefillAlertNotifications(alert: StoredRefillAlert): Promise<void> {
  const title = formatRefillAlertTitle(alert);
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
            alertId: alert.alertId,
            playerId: alert.playerId,
            amount: alert.amount,
          })
        ),
    ]);
  } catch (err) {
    console.error('[RefillMonitorStore] Failed to dispatch alert notifications:', err);
  }
}
