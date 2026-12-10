import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import { dbQuery, isDatabaseConfigured } from '@/lib/db';
import type { PushScope, PushSubscriptionRecord } from '@/types/database';

interface LocalVapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

interface LocalPushStore {
  vapidKeys?: LocalVapidKeys;
  subscriptions: PushSubscriptionRecord[];
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  type?: string;
  accountId?: string;
}

export interface PushSendResult {
  sent: number;
  failed: number;
  pruned: number;
  errors: string[];
}

function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.VERCEL ||
      process.env.VERCEL_ENV ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.NETLIFY
  );
}

function getLocalPushFile(): string {
  return path.join(/*turbopackIgnore: true*/ process.cwd(), '.refill-monitor-push.json');
}

function readLocalPushStore(): LocalPushStore {
  try {
    const file = getLocalPushFile();
    if (fs.existsSync(/*turbopackIgnore: true*/ file)) {
      const parsed = JSON.parse(
        fs.readFileSync(/*turbopackIgnore: true*/ file, 'utf8')
      ) as Partial<LocalPushStore>;
      return {
        vapidKeys: parsed.vapidKeys,
        subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
      };
    }
  } catch {
    // Fallback to empty store
  }
  return { subscriptions: [] };
}

function writeLocalPushStore(data: LocalPushStore): void {
  try {
    fs.writeFileSync(
      /*turbopackIgnore: true*/ getLocalPushFile(),
      JSON.stringify(data, null, 2),
      'utf8'
    );
  } catch (err) {
    console.error('[WebPush] Failed to persist local push store:', err);
  }
}

function normalizeVapidSubject(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return 'mailto:admin@example.com';
  if (
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  ) {
    return trimmed;
  }
  if (trimmed.includes('@')) {
    return `mailto:${trimmed}`;
  }
  return 'mailto:admin@example.com';
}

function getVapidConfig(): {
  configured: boolean;
  publicKey: string | null;
  privateKey: string | null;
  subject: string;
  source: 'env' | 'local' | 'none';
} {
  const envPublic =
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim() || process.env.VAPID_PUBLIC_KEY?.trim() || '';
  const envPrivate = process.env.VAPID_PRIVATE_KEY?.trim() || '';
  const subject = normalizeVapidSubject(process.env.VAPID_SUBJECT);

  if (envPublic && envPrivate) {
    return {
      configured: true,
      publicKey: envPublic,
      privateKey: envPrivate,
      subject,
      source: 'env',
    };
  }

  // In local desktop dev without a cloud Postgres DB, auto-generate persistent VAPID keys
  // so Web Push works out of the box without manual .env.local setup.
  if (!isDatabaseConfigured() && !isServerlessRuntime()) {
    const store = readLocalPushStore();
    if (!store.vapidKeys?.publicKey || !store.vapidKeys?.privateKey) {
      const generated = generateVAPIDKeys();
      store.vapidKeys = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject,
      };
      writeLocalPushStore(store);
    }
    return {
      configured: true,
      publicKey: store.vapidKeys.publicKey,
      privateKey: store.vapidKeys.privateKey,
      subject: normalizeVapidSubject(store.vapidKeys.subject || subject),
      source: 'local',
    };
  }

  return {
    configured: false,
    publicKey: envPublic || null,
    privateKey: null,
    subject,
    source: 'none',
  };
}

export function getPublicVapidInfo(): {
  configured: boolean;
  publicKey: string | null;
  source: 'env' | 'local' | 'none';
  dbConfigured: boolean;
} {
  const cfg = getVapidConfig();
  return {
    configured: cfg.configured,
    publicKey: cfg.publicKey,
    source: cfg.source,
    dbConfigured: isDatabaseConfigured(),
  };
}

export async function upsertPushSubscription(input: {
  userId: string | null;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
  scope: PushScope;
}): Promise<{ id: string; endpoint: string; enabled: boolean; scope: string; created_at: string }> {
  if (!isDatabaseConfigured()) {
    if (isServerlessRuntime()) {
      throw new Error('Database is not configured on serverless deployment.');
    }
    const store = readLocalPushStore();
    const now = new Date().toISOString();
    const idx = store.subscriptions.findIndex((s) => s.endpoint === input.endpoint);
    if (idx >= 0) {
      const existing = store.subscriptions[idx];
      store.subscriptions[idx] = {
        ...existing,
        user_id: input.userId ?? existing.user_id ?? null,
        p256dh: input.p256dh,
        auth: input.auth,
        user_agent: input.userAgent,
        scope: input.scope,
        enabled: true,
        updated_at: now,
      };
      writeLocalPushStore(store);
      const updated = store.subscriptions[idx];
      return {
        id: updated.id,
        endpoint: updated.endpoint,
        enabled: updated.enabled,
        scope: updated.scope ?? input.scope,
        created_at: updated.created_at,
      };
    }

    const record: PushSubscriptionRecord = {
      id: crypto.randomUUID(),
      user_id: input.userId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      user_agent: input.userAgent,
      scope: input.scope,
      enabled: true,
      created_at: now,
      updated_at: now,
    };
    store.subscriptions.unshift(record);
    writeLocalPushStore(store);
    return {
      id: record.id,
      endpoint: record.endpoint,
      enabled: record.enabled,
      scope: record.scope ?? input.scope,
      created_at: record.created_at,
    };
  }

  const { rows } = await dbQuery<{
    id: string;
    endpoint: string;
    enabled: boolean;
    scope: string;
    created_at: string;
  }>(
    `insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, scope, enabled)
     values ($1, $2, $3, $4, $5, $6, true)
     on conflict (endpoint) do update
       set user_id = coalesce(excluded.user_id, public.push_subscriptions.user_id),
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           user_agent = excluded.user_agent,
           scope = excluded.scope,
           enabled = true,
           updated_at = now()
     returning id, endpoint, enabled, scope, created_at`,
    [input.userId, input.endpoint, input.p256dh, input.auth, input.userAgent, input.scope]
  );

  return rows[0];
}

export async function setPushSubscriptionEnabled(input: {
  userId: string | null;
  endpoint?: string;
  enabled: boolean;
}): Promise<void> {
  if (!isDatabaseConfigured()) {
    if (isServerlessRuntime()) return;
    const store = readLocalPushStore();
    const now = new Date().toISOString();
    store.subscriptions = store.subscriptions.map((sub) => {
      if (input.endpoint) {
        return sub.endpoint === input.endpoint
          ? { ...sub, enabled: input.enabled, updated_at: now }
          : sub;
      }
      if (input.userId && sub.user_id === input.userId) {
        return { ...sub, enabled: input.enabled, updated_at: now };
      }
      return sub;
    });
    writeLocalPushStore(store);
    return;
  }

  if (input.userId) {
    if (input.endpoint) {
      await dbQuery(
        `update public.push_subscriptions
         set enabled = $1, updated_at = now()
         where user_id = $2 and endpoint = $3`,
        [input.enabled, input.userId, input.endpoint]
      );
    } else {
      await dbQuery(
        `update public.push_subscriptions
         set enabled = $1, updated_at = now()
         where user_id = $2`,
        [input.enabled, input.userId]
      );
    }
  } else if (input.endpoint) {
    await dbQuery(
      `update public.push_subscriptions
       set enabled = $1, updated_at = now()
       where endpoint = $2 and user_id is null`,
      [input.enabled, input.endpoint]
    );
  }
}

export async function deletePushSubscription(input: {
  userId: string | null;
  endpoint?: string | null;
}): Promise<void> {
  if (!isDatabaseConfigured()) {
    if (isServerlessRuntime()) return;
    const store = readLocalPushStore();
    if (input.endpoint) {
      store.subscriptions = store.subscriptions.filter((s) => s.endpoint !== input.endpoint);
    } else if (input.userId) {
      store.subscriptions = store.subscriptions.filter((s) => s.user_id !== input.userId);
    }
    writeLocalPushStore(store);
    return;
  }

  if (input.userId) {
    if (input.endpoint) {
      await dbQuery(
        `delete from public.push_subscriptions where user_id = $1 and endpoint = $2`,
        [input.userId, input.endpoint]
      );
    } else {
      await dbQuery(`delete from public.push_subscriptions where user_id = $1`, [input.userId]);
    }
  } else if (input.endpoint) {
    await dbQuery(
      `delete from public.push_subscriptions where endpoint = $1 and user_id is null`,
      [input.endpoint]
    );
  }
}

export async function getPushSubscriptionSummary(input: {
  userId: string | null;
  endpoint?: string | null;
  scope?: string | null;
}): Promise<{
  subscribed: boolean;
  deviceCount: number;
  subscriptions: Array<{
    id: string;
    endpoint: string;
    user_agent: string | null;
    scope?: string;
    enabled: boolean;
    created_at: string;
    updated_at: string;
  }>;
}> {
  if (!isDatabaseConfigured()) {
    if (isServerlessRuntime()) {
      return { subscribed: false, deviceCount: 0, subscriptions: [] };
    }
    const store = readLocalPushStore();
    const enabledSubs = store.subscriptions.filter((s) => s.enabled);
    const subscribed = input.endpoint
      ? enabledSubs.some((s) => s.endpoint === input.endpoint)
      : enabledSubs.length > 0;

    return {
      subscribed,
      deviceCount: enabledSubs.length,
      subscriptions: input.userId
        ? store.subscriptions
            .filter((s) => s.user_id === input.userId)
            .map((s) => ({
              id: s.id,
              endpoint: s.endpoint,
              user_agent: s.user_agent,
              scope: s.scope,
              enabled: s.enabled,
              created_at: s.created_at,
              updated_at: s.updated_at,
            }))
        : [],
    };
  }

  if (input.userId) {
    const { rows } = await dbQuery<{
      id: string;
      endpoint: string;
      user_agent: string | null;
      scope: string;
      enabled: boolean;
      created_at: string;
      updated_at: string;
    }>(
      `select id, endpoint, user_agent, scope, enabled, created_at, updated_at
       from public.push_subscriptions
       where user_id = $1
       order by created_at desc`,
      [input.userId]
    );
    const enabledCount = rows.filter((r) => r.enabled).length;
    const subscribed = input.endpoint
      ? rows.some((r) => r.enabled && r.endpoint === input.endpoint)
      : enabledCount > 0;
    return {
      subscribed,
      deviceCount: enabledCount,
      subscriptions: rows,
    };
  }

  const countQuery =
    input.scope === 'admin'
      ? `select count(*)::int as cnt from public.push_subscriptions where enabled = true and scope = 'admin'`
      : `select count(*)::int as cnt from public.push_subscriptions where enabled = true`;

  const [countRes, endpointRes] = await Promise.all([
    dbQuery<{ cnt: number }>(countQuery),
    input.endpoint
      ? dbQuery<{ enabled: boolean }>(
          `select enabled from public.push_subscriptions where endpoint = $1 limit 1`,
          [input.endpoint]
        )
      : Promise.resolve({ rows: [] as Array<{ enabled: boolean }> }),
  ]);

  return {
    subscribed: Boolean(endpointRes.rows[0]?.enabled),
    deviceCount: countRes.rows[0]?.cnt ?? 0,
    subscriptions: [],
  };
}

export async function sendWebPushToSubscriptions(
  subscriptions: PushSubscriptionRecord[],
  payload: PushPayload
): Promise<PushSendResult> {
  const vapid = getVapidConfig();
  if (!vapid.configured || !vapid.publicKey || !vapid.privateKey) {
    return {
      sent: 0,
      failed: subscriptions.length,
      pruned: 0,
      errors: ['VAPID keys are not configured on this server.'],
    };
  }

  if (subscriptions.length === 0) {
    return { sent: 0, failed: 0, pruned: 0, errors: [] };
  }

  let sent = 0;
  let failed = 0;
  const expiredIds: string[] = [];
  const expiredEndpoints: string[] = [];
  const errors: string[] = [];

  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    tag: payload.tag ?? `account-status-${Date.now()}`,
    url: payload.url ?? '/dashboard',
    type: payload.type ?? 'SYSTEM',
    accountId: payload.accountId,
    timestamp: Date.now(),
  });

  await Promise.allSettled(
    subscriptions.map(async (sub) => {
      try {
        await sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          body,
          {
            TTL: 60 * 60,
            urgency: 'high',
            vapidDetails: {
              subject: vapid.subject,
              publicKey: vapid.publicKey!,
              privateKey: vapid.privateKey!,
            },
          }
        );
        sent += 1;
      } catch (err: unknown) {
        const statusCode =
          typeof err === 'object' && err !== null && 'statusCode' in err
            ? (err as { statusCode?: number }).statusCode
            : undefined;
        const errBody =
          typeof err === 'object' && err !== null && 'body' in err
            ? String((err as { body?: unknown }).body ?? '')
            : '';
        const errMsg = err instanceof Error ? err.message : 'Push delivery failed';

        if (statusCode === 404 || statusCode === 410) {
          expiredIds.push(sub.id);
          expiredEndpoints.push(sub.endpoint);
        } else {
          failed += 1;
          const detail = `${statusCode ? `HTTP ${statusCode}: ` : ''}${errMsg}${errBody ? ` (${errBody.slice(0, 120)})` : ''}`;
          console.error('[WebPush] Send error:', detail);
          errors.push(detail);
        }
      }
    })
  );

  if (expiredIds.length > 0 || expiredEndpoints.length > 0) {
    if (isDatabaseConfigured()) {
      await dbQuery(`delete from public.push_subscriptions where id = any($1::uuid[])`, [
        expiredIds,
      ]).catch((err) => {
        console.error('[WebPush] Failed to prune expired DB subscriptions:', err);
      });
    } else if (!isServerlessRuntime()) {
      const store = readLocalPushStore();
      const expiredSet = new Set(expiredEndpoints);
      store.subscriptions = store.subscriptions.filter((s) => !expiredSet.has(s.endpoint));
      writeLocalPushStore(store);
    }
  }

  return { sent, failed, pruned: expiredIds.length, errors };
}

export async function sendWebPushToUsers(
  userIds: string[],
  payload: PushPayload,
  options?: { includeAdminScope?: boolean }
): Promise<PushSendResult> {
  if (!isDatabaseConfigured()) {
    if (isServerlessRuntime()) {
      return { sent: 0, failed: 0, pruned: 0, errors: [] };
    }
    const store = readLocalPushStore();
    const idSet = new Set(userIds);
    const matching = store.subscriptions.filter(
      (s) =>
        s.enabled &&
        ((s.user_id && idSet.has(s.user_id)) ||
          (options?.includeAdminScope && s.user_id === null && s.scope === 'admin'))
    );
    return sendWebPushToSubscriptions(matching, payload);
  }

  if (userIds.length === 0 && !options?.includeAdminScope) {
    return { sent: 0, failed: 0, pruned: 0, errors: [] };
  }

  let subscriptions: PushSubscriptionRecord[] = [];
  if (options?.includeAdminScope) {
    const { rows } = await dbQuery<PushSubscriptionRecord>(
      `select * from public.push_subscriptions
       where enabled = true
         and (user_id = any($1::uuid[]) or (user_id is null and scope = 'admin'))`,
      [userIds]
    );
    subscriptions = rows;
  } else {
    const { rows } = await dbQuery<PushSubscriptionRecord>(
      `select * from public.push_subscriptions
       where user_id = any($1::uuid[]) and enabled = true`,
      [userIds]
    );
    subscriptions = rows;
  }

  return sendWebPushToSubscriptions(subscriptions, payload);
}

export async function sendWebPushToAllEnabled(payload: PushPayload): Promise<PushSendResult> {
  if (!isDatabaseConfigured()) {
    if (isServerlessRuntime()) {
      return { sent: 0, failed: 0, pruned: 0, errors: [] };
    }
    const store = readLocalPushStore();
    return sendWebPushToSubscriptions(
      store.subscriptions.filter((s) => s.enabled),
      payload
    );
  }

  const { rows } = await dbQuery<PushSubscriptionRecord>(
    `select * from public.push_subscriptions where enabled = true`
  );
  return sendWebPushToSubscriptions(rows, payload);
}

export async function sendWebPushToEndpoint(
  endpoint: string,
  payload: PushPayload
): Promise<PushSendResult> {
  if (!isDatabaseConfigured()) {
    if (isServerlessRuntime()) {
      return { sent: 0, failed: 0, pruned: 0, errors: ['Database is not configured.'] };
    }
    const store = readLocalPushStore();
    const match = store.subscriptions.filter((s) => s.enabled && s.endpoint === endpoint);
    return sendWebPushToSubscriptions(match, payload);
  }

  const { rows } = await dbQuery<PushSubscriptionRecord>(
    `select * from public.push_subscriptions where endpoint = $1 and enabled = true`,
    [endpoint]
  );
  return sendWebPushToSubscriptions(rows, payload);
}
